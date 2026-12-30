import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
    initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
    collection, doc, onSnapshot, query, where, setDoc, updateDoc, deleteDoc,
    writeBatch, getDocsFromServer, arrayUnion, arrayRemove, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
    MIN_GAMES, gamePlayers, leaderboard, summarize, dayScore, filterPeriod,
    sortGames, playerDetail, strengthRange, isoDate, gameDay
} from "./stats.js?v=3";

const app = initializeApp({
    apiKey: "AIzaSyA0ea1lrXK4qr5ZQvcWYlovp1vMTAYETio",
    authDomain: "karty-hospoda.firebaseapp.com",
    projectId: "karty-hospoda",
    storageBucket: "karty-hospoda.firebasestorage.app",
    messagingSenderId: "998922695041",
    appId: "1:998922695041:web:89726985a2f35ce2773880",
    measurementId: "G-YSEY4XHZV6"
});
const db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});

const PIN = "4321"; // Jen pojistka proti omylu, ne zabezpečení: kód je veřejný.

const state = {
    players: null,          // všichni včetně skrytých; null = ještě nenačteno
    sessions: null,
    sessionsSynced: false,  // true, až server potvrdí, zda běží nějaký den
    dayGames: {},           // hry podle ID dne
    allGames: null,
    period: 'all',
    picked: new Set(),
    pickedDate: null,
    offline: false,
    loadError: false,
    justWon: null
};

// ================= POMOCNÉ =================
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const plural = (n, one, few, many) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
const winsText = n => plural(n, 'výhra', 'výhry', 'výher');
const gamesText = n => plural(n, 'hra', 'hry', 'her');
const playersText = n => plural(n, 'hráč', 'hráči', 'hráčů');
const decimal = n => n.toLocaleString('cs-CZ', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function dateText(iso, long = false) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    if (!y || !m || !d) return 'Bez data';
    return new Date(y, m - 1, d).toLocaleDateString('cs-CZ',
        long ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }
             : { day: 'numeric', month: 'numeric', year: 'numeric' });
}
const timeText = ms => ms ? new Date(ms).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }) : '';

const visiblePlayers = () => (state.players || []).filter(p => !p.archived);
function playerName(id) {
    if (!state.players) return '…';
    return state.players.find(p => p.id === id)?.name || 'Smazaný hráč';
}
// Stejná volba jako ve starší verzi, aby všechny telefony ukazovaly tentýž den.
const activeSession = () => (state.sessions || []).find(s => s.active === true) || null;
const sessionById = id => (state.sessions || []).find(s => s.id === id);

/** Přepíše obsah, jen když se změnil: překreslení uprostřed klepnutí by klepnutí zahodilo. */
const drawn = new WeakMap();
function put(id, html) {
    const el = $(id);
    if (!el || drawn.get(el) === html) return;
    el.innerHTML = html;
    drawn.set(el, html);
}

function errorText(e) {
    if (e?.code === 'permission-denied') return 'Databáze tuto změnu nepovolila. Je potřeba upravit pravidla ve Firebase.';
    if (e?.code === 'unavailable') return 'Na tohle je potřeba připojení k internetu.';
    return 'Nepovedlo se to uložit. Zkus to znovu.';
}

/** Zápis se hned projeví v telefonu; na server se nečeká, aby hra jela i bez signálu. */
function save(promise) {
    promise.catch(e => { console.error(e); toast(errorText(e)); });
}

// ================= LIŠTA A DIALOG =================
let toastTimer;
function toast(text, action, run) {
    clearTimeout(toastTimer);
    const el = $('toast');
    el.innerHTML = `<span>${esc(text)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
    el.hidden = false;
    document.body.classList.add('has-toast');
    if (action) el.querySelector('button').onclick = () => { hideToast(); run(); };
    toastTimer = setTimeout(hideToast, 6000);
}
function hideToast() {
    clearTimeout(toastTimer);
    $('toast').hidden = true;
    document.body.classList.remove('has-toast');
}

/** Vrátí hodnotu zvoleného tlačítka, nebo null při zrušení. */
function ask({ title, text = '', options, pin = false }) {
    const dlg = $('dialog');
    return new Promise(resolve => {
        dlg.innerHTML = `
            <form method="dialog" aria-labelledby="dlgTitle">
                <h2 id="dlgTitle">${esc(title)}</h2>
                ${text ? `<p>${esc(text)}</p>` : ''}
                ${pin ? `<input type="password" inputmode="numeric" autocomplete="off" aria-label="PIN" placeholder="PIN"><p class="error" role="alert"></p>` : ''}
                <div class="actions">
                    ${options.map((o, i) => `<button class="btn ${o.kind || ''}" ${pin ? 'type="submit"' : 'type="button"'} data-i="${i}">${esc(o.label)}</button>`).join('')}
                    <button class="btn plain" type="button" data-i="-1">Zrušit</button>
                </div>
            </form>`;
        let result = null;
        const input = dlg.querySelector('input');
        const choose = i => {
            if (i >= 0 && pin && input.value !== PIN) {
                dlg.querySelector('.error').textContent = 'Nesprávný PIN.';
                input.value = '';
                input.focus();
                return;
            }
            result = i >= 0 ? options[i].value ?? true : null;
            dlg.close();
        };
        dlg.querySelector('form').onsubmit = e => { e.preventDefault(); choose(Number(e.submitter?.dataset.i ?? 0)); };
        dlg.querySelectorAll('button[type=button]').forEach(b => b.onclick = () => choose(Number(b.dataset.i)));
        dlg.onclose = () => resolve(result);
        dlg.showModal();
        if (input) input.focus();
    });
}

// ================= DATA =================
function fail(e) {
    console.error(e);
    state.loadError = true;
    refresh();
}

function toGame(d) {
    const raw = d.get('timestamp');
    const data = d.data({ serverTimestamps: 'estimate' });
    return { ...data, id: d.id, time: data.timestamp?.toMillis?.() || 0, pending: !raw && d.metadata.hasPendingWrites };
}
/** Hra bez potvrzeného času je vždy ta nejnovější, i když telefonu nejdou hodiny přesně. */
function ordered(games) {
    const sorted = sortGames(games);
    return [...sorted.filter(g => !g.pending), ...sorted.filter(g => g.pending)];
}

function listen() {
    onSnapshot(collection(db, 'players'), snap => {
        state.players = snap.docs.map(d => ({ ...d.data(), id: d.id, name: String(d.data().name || '?') }))
            .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
        refresh();
    }, fail);

    onSnapshot(collection(db, 'sessions'), { includeMetadataChanges: true }, snap => {
        state.sessions = snap.docs.map(d => ({ ...d.data(), id: d.id, playerIds: d.data().playerIds || [] }));
        if (!snap.metadata.fromCache) state.sessionsSynced = true;
        clearTimeout(listen.timer);
        if (snap.metadata.fromCache) {
            // Po startu chvíli čteme z mezipaměti vždy; hlásit to má smysl, až když to trvá.
            listen.timer = setTimeout(() => { state.offline = true; refresh(); }, 5000);
        } else state.offline = false;
        const active = activeSession();
        if (active) watchDay(active.id);
        refresh();
    }, fail);
}

const watched = new Set();
function watchDay(id) {
    if (watched.has(id)) return;
    watched.add(id);
    onSnapshot(query(collection(db, 'games'), where('sessionId', '==', id)), snap => {
        state.dayGames[id] = ordered(snap.docs.map(toGame));
        refresh();
    }, fail);
}

function watchAllGames() {
    if (watched.has('*')) return;
    watched.add('*');
    onSnapshot(collection(db, 'games'), snap => { state.allGames = snap.docs.map(toGame); refresh(); }, fail);
}

/** Hry s datem herního dne; hry, které zbyly po smazaném dni, se nepočítají. */
function datedGames() {
    const dates = new Map((state.sessions || []).map(s => [s.id, s.date]));
    return state.allGames.filter(g => dates.has(g.sessionId))
        .map(g => ({ ...g, date: dates.get(g.sessionId) || (g.time ? isoDate(new Date(g.time)) : '') }));
}

// ================= OBRAZOVKY =================
// html() se vykreslí jednou při otevření, fill() při každé změně dat (nesahá na rozepsaná políčka).
const addForm = `
    <form class="row" data-form="addPlayer">
        <input type="text" name="name" maxlength="30" autocomplete="off" placeholder="Nové jméno" aria-label="Jméno nového hráče">
        <button class="btn">Přidat</button>
    </form>`;

function scoreList(rows) {
    return `<ul class="list">${rows.map(r => `
        <li class="item"><span class="name">${esc(playerName(r.id))}</span><span class="num amber">${winsText(r.wins)}</span></li>`).join('')}</ul>`;
}

function gameList(games, sessionId) {
    return `<ol class="list">${games.map((g, i) => `
        <li><button class="item" data-act="editGame" data-id="${esc(g.id)}" data-session="${esc(sessionId)}">
            <span class="muted num">${i + 1}.</span>
            <span class="name">${esc(playerName(g.winnerId))}</span>
            <span class="muted small">${timeText(g.time)}</span>
            <span class="muted small">Upravit</span>
        </button></li>`).reverse().join('')}</ol>`;
}

const screens = {
    menu: {
        title: 'Karetní Notýsek',
        html: () => `<div class="stack home" id="menu"></div>`,
        fill() {
            const active = activeSession();
            put('menu', `
                ${active ? `<button class="btn live big" data-go="hra">Pokračovat ve hře</button>
                    <p class="center muted small">Rozehráno ${esc(dateText(active.date))}, ${playersText(active.playerIds.length)} u stolu</p>`
                : `<button class="btn primary big" data-go="novy">Nový herní den</button>`}
                <button class="btn big" data-go="statistiky">Statistiky a žebříček</button>
                <div class="two">
                    <button class="btn" data-go="historie">Historie</button>
                    <button class="btn" data-go="hraci">Hráči</button>
                </div>
                <button class="btn plain" data-go="navod">Návod</button>`);
        }
    },

    novy: {
        title: 'Nový herní den', back: 'menu',
        open() { state.picked.clear(); state.pickedDate = gameDay(new Date()); },
        html: () => `<div class="stack">
            <label class="field">Datum<input type="date" id="sessionDate" value="${state.pickedDate}"></label>
            <div class="row between"><h3>Kdo sedí u stolu?</h3><span class="small muted" id="pickedCount"></span></div>
            <div id="pickList"></div>
            ${addForm}
            <button class="btn primary big" data-act="startSession" id="startBtn">Začít hrát</button>
        </div>`,
        fill() {
            if (activeSession()) return go('hra', '', true);
            const players = visiblePlayers();
            put('pickList', !state.players ? `<p class="empty">Načítám hráče…</p>`
                : !players.length ? `<p class="empty">Zatím tu nikdo není. Přidej první hráče níže.</p>`
                : `<div class="list">${players.map(p => `
                    <label class="item"><input type="checkbox" data-change="pick" value="${esc(p.id)}" ${state.picked.has(p.id) ? 'checked' : ''}>
                        <span class="name">${esc(p.name)}</span></label>`).join('')}</div>`);
            put('pickedCount', `Vybráno: ${state.picked.size}`);
            $('startBtn').disabled = state.picked.size < 2;
        }
    },

    hra: {
        title: 'Hra', back: 'menu',
        end: `<button class="btn compact danger" data-act="endSession">Ukončit</button>`,
        html: () => `<div class="stack">
            <p class="center muted small" id="gameInfo"></p>
            <div class="wins" id="winButtons"></div>
            <p class="last muted small" id="lastGame"></p>
            <div class="two">
                <button class="btn" data-act="undoLast" id="undoBtn">Vrátit poslední</button>
                <button class="btn" data-go="stul">Změnit hráče</button>
            </div>
            <div class="two">
                <button class="btn" data-act="openGames">Seznam her</button>
                <button class="btn" data-go="statistiky">Statistiky</button>
            </div>
            <h3>Dnešní skóre</h3>
            <div id="score"></div>
        </div>`,
        fill() {
            const s = activeSession();
            if (!s) {
                if (state.sessionsSynced) return go('menu', '', true);
                return put('winButtons', '');
            }
            const games = state.dayGames[s.id];
            const score = dayScore(games || [], s.playerIds);
            const wins = new Map(score.map(r => [r.id, r.wins]));
            put('gameInfo', `${esc(dateText(s.date, true))} · ${games ? gamesText(games.length) : 'načítám…'}<br>Klepni na toho, kdo vyhrál`);
            put('winButtons', s.playerIds.map(id => `
                <button class="win ${state.justWon === id ? 'just' : ''}" data-act="recordWin" data-id="${esc(id)}">
                    <span class="label">${esc(playerName(id))}</span><span class="count">${wins.get(id)}</span>
                </button>`).join(''));
            const last = games?.at(-1);
            put('lastGame', last ? `Poslední výhra: ${esc(playerName(last.winnerId))}, ${timeText(last.time)}` : '');
            $('undoBtn').disabled = !last;
            put('score', scoreList(score));
        }
    },

    stul: {
        title: 'Hráči u stolu', back: 'hra',
        html: () => `<div class="stack">
            <p class="muted">Změna platí od další hry. Odehrané hry zůstanou, jak byly.</p>
            <div id="tableList"></div>
            ${addForm}
            <button class="btn primary" data-go="hra">Hotovo</button>
        </div>`,
        fill() {
            const s = activeSession();
            if (!s) return state.sessionsSynced ? go('menu', '', true) : undefined;
            const ids = new Set(s.playerIds);
            const people = [...visiblePlayers(), ...s.playerIds.filter(id => !visiblePlayers().some(p => p.id === id))
                .map(id => ({ id, name: playerName(id) }))];
            put('tableList', `<div class="list">${people.map(p => `
                <label class="item"><input type="checkbox" data-change="seat" value="${esc(p.id)}" ${ids.has(p.id) ? 'checked' : ''}>
                    <span class="name">${esc(p.name)}</span></label>`).join('')}</div>`);
        }
    },

    den: {
        title: 'Herní den',
        back: id => activeSession()?.id === id ? 'hra' : 'historie',
        open: id => watchDay(id),
        html: () => `<div class="stack" id="day"></div>`,
        fill(id) {
            const s = sessionById(id), games = state.dayGames[id];
            if (!s && state.sessionsSynced) return put('day', `<p class="empty">Tento den už v historii není.</p>`);
            if (!s || !games) return put('day', `<p class="empty">Načítám hry…</p>`);
            put('day', `
                <p class="center muted">${esc(dateText(s.date, true))} · ${gamesText(games.length)}</p>
                ${games.length ? `<h3>Skóre</h3>${scoreList(dayScore(games, s.playerIds))}<h3>Seznam her</h3>${gameList(games, id)}`
                    : `<p class="empty">Zatím žádná hra.</p>`}
                <button class="btn danger gap" data-act="deleteSession" data-id="${esc(id)}">Smazat celý den</button>`);
        }
    },

    historie: {
        title: 'Historie', back: 'menu',
        html: () => `<div id="history"></div>`,
        fill() {
            if (!state.sessions || (!state.sessions.length && !state.sessionsSynced)) return put('history', `<p class="empty">Načítám historii…</p>`);
            const list = [...state.sessions].sort((a, b) => String(b.date).localeCompare(String(a.date))
                || (b.createdAt?.seconds || Infinity) - (a.createdAt?.seconds || Infinity) || 0);
            put('history', !list.length ? `<p class="empty">Zatím žádný odehraný den.</p>` : `<div class="list">${list.map(s => `
                <button class="item" data-go="den" data-id="${esc(s.id)}">
                    <span class="name">${esc(dateText(s.date))}</span>
                    ${s.active ? '<span class="tag">Hraje se</span>' : ''}
                    <span class="muted small">${playersText(s.playerIds.length)}</span>
                </button>`).join('')}</div>`);
        }
    },

    hraci: {
        title: 'Hráči', back: 'menu',
        html: () => `<div class="stack">${addForm}<div id="players"></div>
            <p class="muted small center">Odebraný hráč zmizí z výběru i žebříčku, v historii zůstane. Když ho přidáš znovu, výsledky se vrátí.</p></div>`,
        fill() {
            const players = visiblePlayers();
            put('players', !state.players ? `<p class="empty">Načítám hráče…</p>` : !players.length ? `<p class="empty">Zatím žádní hráči.</p>`
                : `<ul class="list">${players.map(p => `
                    <li class="item"><span class="name">${esc(p.name)}</span>
                        <button class="btn compact danger" data-act="removePlayer" data-id="${esc(p.id)}" aria-label="Odebrat: ${esc(p.name)}">Odebrat</button></li>`).join('')}</ul>`);
        }
    },

    statistiky: {
        title: 'Žebříček', back: () => activeSession() ? 'hra' : 'menu',
        open: watchAllGames,
        html: () => `<div class="stack">
            <div class="seg" id="periods"></div>
            <div id="board"></div>
            <details><summary>Jak se počítá síla?</summary>
                <p>100 je průměrný hráč. Kdo má 150, vyhrává proti průměrným soupeřům zhruba jedenapůlkrát častěji než oni.</p>
                <p>Počítá se s tím, kolik lidí u stolu sedělo a jak silní jsou. Vyhrát v pěti proti dobrým hráčům proto znamená víc než ve dvou proti slabému.</p>
                <p>Po pár hrách se síla drží blízko 100, aby o pořadí nerozhodlo krátké štěstí. S každou další hrou víc odpovídá skutečným výsledkům.</p>
                <p>V detailu hráče je rozpětí, kde jeho skutečná síla nejspíš leží. Když se rozpětí dvou hráčů hodně překrývají, může být rozdíl mezi nimi jen štěstí.</p>
                <p>V žebříčku je každý, kdo má ve zvoleném období aspoň ${MIN_GAMES} hry.</p>
            </details>
        </div>`,
        fill() {
            put('periods', [['month', 'Tento měsíc'], ['year', 'Tento rok'], ['all', 'Celkem']].map(([k, label]) =>
                `<button data-act="period" data-id="${k}" aria-pressed="${state.period === k}">${label}</button>`).join(''));
            if (!state.allGames || !state.players || !state.sessions) return put('board', `<p class="empty">Počítám…</p>`);
            const rows = leaderboard(filterPeriod(datedGames(), state.period, gameDay(new Date())), visiblePlayers().map(p => p.id));
            put('board', !rows.length ? `<p class="empty">V tomto období zatím nikdo nemá aspoň ${MIN_GAMES} hry.</p>` : `
                <div class="list">
                    <div class="board-head"><span></span><span>Hráč</span><span>Síla</span><span>Výhry</span><span>V / P</span></div>
                    ${rows.map((r, i) => `<button class="board ${i === 0 ? 'first' : ''}" data-go="hrac" data-id="${esc(r.id)}">
                        <span class="num muted">${i + 1}.</span>
                        <span class="name">${esc(playerName(r.id))}</span>
                        <span class="num amber strength">${r.strength}</span>
                        <span class="num small">${Math.round(r.winrate)} %</span>
                        <span class="num small muted">${r.wins} / ${r.losses}</span>
                    </button>`).join('')}
                </div>`);
        }
    },

    hrac: {
        title: id => playerName(id), back: 'statistiky',
        open: watchAllGames,
        html: () => `<div class="stack" id="detail"></div>`,
        fill(id) {
            if (!state.allGames || !state.players || !state.sessions) return put('detail', `<p class="empty">Počítám…</p>`);
            const games = filterPeriod(datedGames(), state.period, gameDay(new Date()));
            const r = summarize(games).get(id);
            if (!r) return put('detail', `<p class="empty">V tomto období tu nejsou žádné hry.</p>`);
            const d = playerDetail(games, id), range = strengthRange(games, id);
            const label = { month: 'Tento měsíc', year: 'Tento rok', all: 'Celkem' }[state.period];
            put('detail', `
                <div class="center"><div class="hero amber">${r.strength}</div>
                    <p class="muted">Síla, kde 100 je průměr · ${label}</p>
                    <p class="muted small" id="range">Skutečná síla je nejspíš mezi ${range.low} a ${range.high}</p></div>
                <div class="list facts">
                    <div><span class="muted">Výhry a prohry</span><b>${r.wins} / ${r.losses} (${decimal(r.winrate)} %)</b></div>
                    <div><span class="muted">Průměrný hráč by vyhrál</span><b>${decimal(r.expected)}×</b></div>
                    <div><span class="muted">Nejdelší série</span><b>${winsText(d.longest)}</b></div>
                    <div><span class="muted">Nejlepší den</span><b>${d.best ? `${esc(dateText(d.best.date))}<br>${winsText(d.best.wins)} z ${d.best.total}` : '–'}</b></div>
                    <div><span class="muted">Herní dny</span><b>${d.days}</b></div>
                </div>
                ${d.trend.length > 1 ? `<h3>Vývoj síly</h3><div class="list chart">${chart(d.trend)}
                    <p class="center small" id="readout"></p></div>` : ''}`);
            bindChart(d.trend);
        }
    },

    navod: {
        title: 'Návod', back: 'menu',
        html: () => `<ul class="guide">
            <li><b>Pro jaké hry to je</b>V každé hře jeden vyhraje a všichni ostatní u stolu prohrají.</li>
            <li><b>Zápis</b>Založ herní den, vyber hráče a po každé hře klepni na vítěze. Omyl hned vrátíš tlačítkem Vrátit.</li>
            <li><b>Oprava starší hry</b>V Seznamu her klepni na hru. Můžeš změnit vítěze, nebo ji smazat.</li>
            <li><b>Někdo přišel nebo odešel</b>Použij Změnit hráče. Den nemusíš ukončovat.</li>
            <li><b>Bez signálu</b>Piš dál a nech appku otevřenou. Výhry se odešlou, jakmile se signál vrátí.</li>
            <li><b>Víc telefonů</b>Všichni vidí stejnou hru. Domluvte se ale, kdo zapisuje, ať není výhra dvakrát.</li>
            <li><b>Mazání</b>Odebrání hráče, smazání dne a úpravy ukončených dnů chrání PIN.</li>
        </ul>`,
        fill() {}
    }
};

// ---------- Graf vývoje ----------
const CH = { w: 340, h: 170, l: 36, r: 14, t: 12, b: 26 };
function chartScale(trend) {
    const values = [100, ...trend.map(t => t.strength)];
    const lo = Math.floor((Math.min(...values) - 5) / 10) * 10, hi = Math.ceil((Math.max(...values) + 5) / 10) * 10;
    return {
        lo, hi,
        x: i => CH.l + i * (CH.w - CH.l - CH.r) / (trend.length - 1),
        y: v => CH.t + (hi - v) / (hi - lo) * (CH.h - CH.t - CH.b)
    };
}
function chart(trend) {
    const { lo, hi, x, y } = chartScale(trend);
    const ticks = [...new Set([hi, 100, lo])].filter(v => v === 100 || Math.abs(y(v) - y(100)) > 14);
    const end = trend.length - 1;
    return `<svg id="chart" viewBox="0 0 ${CH.w} ${CH.h}" role="img" aria-label="Vývoj síly od ${trend[0].strength} do ${trend[end].strength}">
        ${ticks.map(v => `<text x="${CH.l - 7}" y="${y(v) + 4}" text-anchor="end">${v}</text>`).join('')}
        <line class="base" x1="${CH.l}" x2="${CH.w - CH.r}" y1="${y(100)}" y2="${y(100)}"/>
        <line class="cross" id="cross" y1="${CH.t}" y2="${CH.h - CH.b}"/>
        <polyline class="line" points="${trend.map((t, i) => `${x(i).toFixed(1)},${y(t.strength).toFixed(1)}`).join(' ')}"/>
        <circle class="dot" id="dot" r="5"/>
        <text x="${CH.l}" y="${CH.h - 6}">${esc(dateText(trend[0].date))}</text>
        <text x="${CH.w - CH.r}" y="${CH.h - 6}" text-anchor="end">${esc(dateText(trend[end].date))}</text>
    </svg>`;
}
function bindChart(trend) {
    const svg = $('chart');
    if (!svg) return;
    const { x, y } = chartScale(trend);
    const show = i => {
        $('cross').setAttribute('x1', x(i));
        $('cross').setAttribute('x2', x(i));
        $('dot').setAttribute('cx', x(i));
        $('dot').setAttribute('cy', y(trend[i].strength));
        $('readout').textContent = `${dateText(trend[i].date)}: síla ${trend[i].strength}`;
    };
    svg.onpointermove = svg.onpointerdown = e => {
        const box = svg.getBoundingClientRect();
        const pos = ((e.clientX - box.left) / box.width * CH.w - CH.l) / (CH.w - CH.l - CH.r);
        show(Math.max(0, Math.min(trend.length - 1, Math.round(pos * (trend.length - 1)))));
    };
    show(trend.length - 1);
}

// ================= NAVIGACE =================
let current = { name: 'menu', id: '' };

function go(name, id = '', replace = false) {
    const hash = `#${name}${id ? '/' + encodeURIComponent(id) : ''}`;
    if (location.hash === hash) return;
    if (replace) { history.replaceState(null, '', hash); navigate(); }
    else location.hash = hash;
}

function navigate() {
    const [name, id = ''] = location.hash.slice(1).split('/');
    current = Object.hasOwn(screens, name) ? { name, id: decodeURIComponent(id) } : { name: 'menu', id: '' };
    const s = screens[current.name];
    s.open?.(current.id);
    $('main').innerHTML = s.html();
    $('main').scrollTop = 0;
    refresh();
    keepAwake();
}

const value = (v) => typeof v === 'function' ? v(current.id) : v;

function refresh() {
    const s = screens[current.name];
    $('header').className = s.back ? '' : 'home';
    put('header', `
        ${s.back ? `<button class="btn plain back" data-go="${value(s.back)}">‹ Zpět</button>` : ''}
        <h1>${esc(value(s.title))}</h1>
        ${s.end ? `<div class="end">${s.end}</div>` : ''}`);
    const offline = state.offline || !navigator.onLine;
    $('banner').hidden = !offline && !state.loadError;
    $('banner').textContent = state.loadError ? 'Data se nepodařilo načíst. Zkus stránku obnovit.'
        : 'Bez připojení. Zápisy se odešlou, až se vrátí signál.';
    s.fill(current.id);
}

// ================= AKCE =================
let locked = false;
function lock(ms) {
    if (locked) return false;
    locked = true;
    setTimeout(() => { locked = false; }, ms);
    return true;
}

function removeGame(game, message) {
    save(deleteDoc(doc(db, 'games', game.id)));
    toast(message, 'Obnovit', () => {
        const { sessionId, winnerId, loserIds, timestamp } = game;
        save(setDoc(doc(db, 'games', game.id), { sessionId, winnerId, loserIds: loserIds || [], timestamp: timestamp || serverTimestamp() }));
    });
}

const actions = {
    recordWin(id) {
        const s = activeSession();
        if (!s || !s.playerIds.includes(id) || !lock(700)) return;
        const ref = doc(collection(db, 'games'));
        save(setDoc(ref, {
            sessionId: s.id,
            winnerId: id,
            loserIds: s.playerIds.filter(p => p !== id),
            timestamp: serverTimestamp()
        }));
        navigator.vibrate?.(40);
        state.justWon = id;
        setTimeout(() => { state.justWon = null; refresh(); }, 900);
        toast(`Výhra: ${playerName(id)}`, 'Vrátit', () => save(deleteDoc(ref)));
        refresh();
    },

    undoLast() {
        const last = state.dayGames[activeSession()?.id]?.at(-1);
        if (last && lock(700)) removeGame(last, `Smazána výhra: ${playerName(last.winnerId)}`);
    },

    openGames() {
        const s = activeSession();
        if (s) go('den', s.id);
    },

    async editGame(id, el) {
        const sessionId = el.dataset.session;
        const find = () => state.dayGames[sessionId]?.find(g => g.id === id);
        const game = find();
        if (!game) return;
        const table = gamePlayers(game);
        const choice = await ask({
            title: 'Kdo tu hru vyhrál?',
            text: `Teď je zapsáno: ${playerName(game.winnerId)}`,
            options: [
                ...table.filter(p => p !== game.winnerId).map(p => ({ label: playerName(p), value: p })),
                { label: 'Smazat hru', kind: 'danger', value: '#delete' }
            ]
        });
        if (!choice) return;
        if (activeSession()?.id !== sessionId && !await ask({
            title: 'Upravit ukončený den?', text: 'Změna se projeví i ve statistikách.', pin: true,
            options: [{ label: 'Potvrdit', kind: 'primary' }]
        })) return;
        if (!find()) return toast('Tuhle hru mezitím někdo smazal.');
        if (choice === '#delete') return removeGame(game, `Smazána výhra: ${playerName(game.winnerId)}`);
        save(updateDoc(doc(db, 'games', id), { winnerId: choice, loserIds: table.filter(p => p !== choice) }));
        toast(`Opraveno. Výhra: ${playerName(choice)}`);
    },

    startSession() {
        if (activeSession()) return go('hra');
        if (!state.sessionsSynced) return toast('Bez připojení nejde ověřit, jestli už neběží jiný den.');
        const date = $('sessionDate').value;
        if (!date) return toast('Vyber datum.');
        if (state.picked.size < 2 || !lock(1500)) return;
        save(setDoc(doc(collection(db, 'sessions')), {
            date, playerIds: [...state.picked], active: true, createdAt: serverTimestamp()
        }));
        // Do hry přepne screens.novy.fill, jakmile se den objeví v datech.
    },

    async endSession() {
        const s = activeSession();
        if (!s || !await ask({
            title: 'Ukončit herní den?', text: 'Den se uloží do historie. Další výhry už do něj nepůjde zapsat.',
            options: [{ label: 'Ukončit den', kind: 'danger' }]
        })) return;
        hideToast();
        save(updateDoc(doc(db, 'sessions', s.id), { active: false }));
        go('den', s.id, true);
    },

    async deleteSession(id) {
        if (!await ask({
            title: 'Smazat celý den?', text: 'Smažou se i všechny jeho hry a zmizí ze statistik. Nejde to vrátit.', pin: true,
            options: [{ label: 'Smazat den', kind: 'danger' }]
        })) return;
        try {
            // Ze serveru, ať se smažou i hry, které tenhle telefon ještě nezná.
            const snap = await getDocsFromServer(query(collection(db, 'games'), where('sessionId', '==', id)));
            const refs = [...snap.docs.map(d => d.ref), doc(db, 'sessions', id)];
            for (let i = 0; i < refs.length; i += 400) {
                const batch = writeBatch(db);
                refs.slice(i, i + 400).forEach(r => batch.delete(r));
                await batch.commit();
            }
            toast('Herní den je smazaný.');
            go('historie', '', true);
        } catch (e) {
            console.error(e);
            toast(errorText(e));
        }
    },

    async removePlayer(id) {
        if (activeSession()?.playerIds.includes(id)) return toast('Tenhle hráč teď hraje. Nejdřív ho odeber od stolu.');
        if (!await ask({
            title: `Odebrat: ${playerName(id)}?`, text: 'Zmizí z výběru a žebříčku. V historii zůstane.', pin: true,
            options: [{ label: 'Odebrat', kind: 'danger' }]
        })) return;
        save(updateDoc(doc(db, 'players', id), { archived: true }));
    },

    period(id) { state.period = id; refresh(); }
};

function addPlayer(form) {
    const input = form.elements.name;
    const name = input.value.trim().replace(/\s+/g, ' ');
    if (!name) return;
    if (!state.players) return toast('Hráči se ještě načítají.');
    const key = name.toLocaleLowerCase('cs');
    const same = state.players.filter(p => p.name.trim().toLocaleLowerCase('cs') === key);
    if (same.some(p => !p.archived)) return toast(`${name} už v seznamu je.`);
    let id = same[0]?.id;
    if (id) save(updateDoc(doc(db, 'players', id), { archived: false }));
    else {
        const ref = doc(collection(db, 'players'));
        id = ref.id;
        save(setDoc(ref, { name, createdAt: serverTimestamp() }));
    }
    input.value = '';
    // Kdo se přidává při výběru, ten bude hrát.
    if (current.name === 'novy') state.picked.add(id);
    if (current.name === 'stul' && activeSession()) seat(id, true);
    refresh();
}

function seat(id, on) {
    const s = activeSession();
    save(updateDoc(doc(db, 'sessions', s.id), { playerIds: on ? arrayUnion(id) : arrayRemove(id) }));
}

document.addEventListener('click', e => {
    const el = e.target.closest('[data-go], [data-act]');
    if (!el || el.disabled) return;
    if (el.dataset.go) go(el.dataset.go, el.dataset.id);
    else actions[el.dataset.act](el.dataset.id, el);
});
document.addEventListener('submit', e => {
    if (e.target.dataset.form !== 'addPlayer') return;
    e.preventDefault();
    addPlayer(e.target);
});
document.addEventListener('change', e => {
    const { change } = e.target.dataset;
    const { value: id, checked } = e.target;
    if (change === 'pick') {
        checked ? state.picked.add(id) : state.picked.delete(id);
        refresh();
    } else if (change === 'seat') {
        const s = activeSession();
        if (!s) return;
        if (!checked && s.playerIds.length <= 2) {
            e.target.checked = true;
            return toast('U stolu musí zůstat aspoň dva hráči.');
        }
        seat(id, checked);
    }
});
document.addEventListener('touchstart', () => {}, { passive: true }); // Safari: zapne :active

// ================= DISPLEJ NEZHASÍNÁ =================
let wakeLock = null, wakePending = false;
async function keepAwake() {
    const want = current.name === 'hra' && document.visibilityState === 'visible';
    if (!want) { wakeLock?.release().catch(() => {}); wakeLock = null; return; }
    if (!navigator.wakeLock || wakePending || (wakeLock && !wakeLock.released)) return;
    wakePending = true;
    try { wakeLock = await navigator.wakeLock.request('screen'); }
    catch { wakeLock = null; /* třeba úsporný režim */ }
    wakePending = false;
    if (current.name !== 'hra') keepAwake();
}
document.addEventListener('visibilitychange', keepAwake);

window.addEventListener('hashchange', navigate);
window.addEventListener('online', refresh);
window.addEventListener('offline', refresh);

navigate();
listen();
