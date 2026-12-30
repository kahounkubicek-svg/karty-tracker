// Čisté výpočty bez Firestore a bez DOM. Testy: node --test

/** Kolik „průměrných“ výher se každému přičte, aby pár šťastných her nerozhodlo žebříček. */
export const PRIOR = 3;
export const MIN_GAMES = 3;

/** Hráči jedné hry bez duplicit; vítěz je první. */
export function gamePlayers(game) {
    return [...new Set([game.winnerId, ...(game.loserIds || [])])];
}

/**
 * Síla hráčů, 1 = průměr.
 *
 * Model: šance na výhru = síla hráče / součet sil všech u stolu
 * (Plackett–Luce pro jednoho vítěze). Výsledek proto bere v úvahu počet
 * hráčů i sílu soupeřů. Počítá se opakovaným dosazováním, dokud se neustálí.
 */
export function computeStrengths(games) {
    const tables = games.map(gamePlayers).filter(t => t.length > 1);
    const wins = new Map();
    tables.forEach(t => t.forEach((id, i) => wins.set(id, (wins.get(id) || 0) + (i === 0 ? 1 : 0))));

    let strength = new Map([...wins.keys()].map(id => [id, 1]));
    for (let round = 0; round < 1000; round++) {
        const load = new Map();
        for (const t of tables) {
            const share = 1 / t.reduce((sum, id) => sum + strength.get(id), 0);
            t.forEach(id => load.set(id, (load.get(id) || 0) + share));
        }
        let change = 0;
        const next = new Map();
        for (const [id, w] of wins) {
            const s = (w + PRIOR) / (PRIOR + load.get(id));
            change = Math.max(change, Math.abs(s - strength.get(id)));
            next.set(id, s);
        }
        strength = next;
        if (change < 1e-9) break;
    }
    return strength;
}

/**
 * 95% rozpětí síly hráče { low, high }, nebo null, když nehrál.
 * Rozptyl v logaritmu síly je prvek inverze informační matice modelu.
 */
export function strengthRange(games, id) {
    const strengths = computeStrengths(games);
    if (!strengths.has(id)) return null;
    const ids = [...strengths.keys()], n = ids.length, me = ids.indexOf(id);
    const index = new Map(ids.map((x, i) => [x, i]));
    const s = ids.map(x => strengths.get(x));
    // Poslední sloupec je pravá strana soustavy (jednotkový vektor hráče).
    const m = s.map((v, i) => [...s.map((_, j) => i === j ? PRIOR * v : 0), i === me ? 1 : 0]);
    for (const table of games.map(gamePlayers).filter(t => t.length > 1)) {
        const seats = table.map(x => index.get(x));
        const sum = seats.reduce((acc, i) => acc + s[i], 0);
        for (const i of seats) {
            m[i][i] += s[i] / sum;
            for (const j of seats) m[i][j] -= s[i] * s[j] / (sum * sum);
        }
    }
    // Matice je pozitivně definitní, takže eliminace nepotřebuje výměnu řádků.
    for (let c = 0; c < n; c++) {
        for (let r = 0; r < n; r++) {
            if (r === c) continue;
            const f = m[r][c] / m[c][c];
            if (f) for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
        }
    }
    const half = 1.96 * Math.sqrt(m[me][n] / m[me][me]);
    return { low: Math.round(s[me] * Math.exp(-half) * 100), high: Math.round(s[me] * Math.exp(half) * 100) };
}

/** Souhrn za hráče: Map id -> { id, wins, losses, total, winrate, expected, strength } */
export function summarize(games) {
    const strengths = computeStrengths(games);
    const out = new Map();
    for (const g of games) {
        const table = gamePlayers(g);
        if (table.length < 2) continue;
        table.forEach((id, i) => {
            const r = out.get(id) || { id, wins: 0, losses: 0, total: 0, expected: 0 };
            r.total++;
            r.expected += 1 / table.length;
            if (i === 0) r.wins++; else r.losses++;
            out.set(id, r);
        });
    }
    for (const r of out.values()) {
        r.winrate = r.wins / r.total * 100;
        r.strength = Math.round(strengths.get(r.id) * 100);
        r.rawStrength = strengths.get(r.id);
    }
    return out;
}

/** Žebříček viditelných hráčů s dostatkem her. */
export function leaderboard(games, visibleIds, minGames = MIN_GAMES) {
    const visible = new Set(visibleIds);
    return [...summarize(games).values()]
        .filter(r => visible.has(r.id) && r.total >= minGames)
        .sort((a, b) => b.rawStrength - a.rawStrength || b.wins - a.wins);
}

/** Výhry za den; hráči u stolu se ukážou i s nulou. */
export function dayScore(games, tableIds = []) {
    const wins = new Map(tableIds.map(id => [id, 0]));
    for (const g of games) {
        gamePlayers(g).forEach((id, i) => wins.set(id, (wins.get(id) || 0) + (i === 0 ? 1 : 0)));
    }
    return [...wins].map(([id, w]) => ({ id, wins: w })).sort((a, b) => b.wins - a.wins);
}

/** period: 'month' | 'year' | 'all'; today a game.date jsou 'RRRR-MM-DD'. */
export function filterPeriod(games, period, today) {
    if (period === 'all') return games;
    const prefix = today.slice(0, period === 'month' ? 7 : 4);
    return games.filter(g => (g.date || '').startsWith(prefix));
}

/** Seřadí hry podle herního dne a času zápisu. */
export function sortGames(games) {
    return [...games].sort((a, b) =>
        (a.date || '').localeCompare(b.date || '') || (a.time || 0) - (b.time || 0));
}

/** Detail hráče: nejdelší série, nejlepší den a vývoj síly po herních dnech. */
export function playerDetail(games, id) {
    const sorted = sortGames(games);
    const mine = sorted.filter(g => gamePlayers(g).includes(id));
    let run = 0, longest = 0;
    const days = new Map();
    for (const g of mine) {
        const won = g.winnerId === id;
        run = won ? run + 1 : 0;
        longest = Math.max(longest, run);
        const d = days.get(g.date) || { date: g.date, wins: 0, total: 0 };
        d.total++;
        if (won) d.wins++;
        days.set(g.date, d);
    }
    const best = [...days.values()].filter(d => d.wins > 0)
        .sort((a, b) => b.wins - a.wins || a.total - b.total)[0] || null;
    const trend = [...days.keys()].map(date => ({
        date,
        strength: Math.round(computeStrengths(sorted.filter(g => (g.date || '') <= (date || ''))).get(id) * 100) || 100
    }));
    return { longest, best, trend, days: days.size };
}

function pad(n) { return String(n).padStart(2, '0'); }

/** Místní datum 'RRRR-MM-DD'. */
export function isoDate(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Herní den: do páté ráno se ještě počítá předchozí večer. */
export function gameDay(now) {
    const d = new Date(now);
    if (d.getHours() < 5) d.setDate(d.getDate() - 1);
    return isoDate(d);
}
