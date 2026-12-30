import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeStrengths, strengthRange, summarize, leaderboard, dayScore, filterPeriod, playerDetail, gameDay
} from '../stats.js';

const g = (winnerId, others, date = '2026-01-01', time = 0) =>
    ({ winnerId, loserIds: [...others], date, time });
const times = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

test('žádné hry', () => {
    assert.equal(computeStrengths([]).size, 0);
    assert.deepEqual(leaderboard([], ['a']), []);
});

test('vyrovnaní hráči mají 100', () => {
    const s = summarize([g('a', 'bc'), g('b', 'ac'), g('c', 'ab')]);
    assert.deepEqual([...s.values()].map(r => r.strength), [100, 100, 100]);
});

test('průměr sil je 1', () => {
    const games = [...times(9, () => g('a', 'bcd')), ...times(4, () => g('b', 'a')), g('d', 'bc'), g('e', 'ad')];
    const s = [...computeStrengths(games).values()];
    assert.ok(Math.abs(s.reduce((x, y) => x + y) / s.length - 1) < 1e-6);
});

test('stejné procento u většího stolu znamená větší sílu', () => {
    const games = [
        ...times(10, () => g('a', 'bcde')), ...times(10, i => g('bcde'[i % 4], ['a', ...'bcde'].filter(x => x !== 'bcde'[i % 4]))),
        ...times(10, () => g('x', 'y')), ...times(10, () => g('y', 'x'))
    ];
    const s = summarize(games);
    assert.equal(s.get('a').winrate, s.get('x').winrate);
    assert.ok(s.get('a').strength > s.get('x').strength);
});

test('výhry nad silným soupeřem váží víc', () => {
    const games = [
        ...times(20, () => g('silny', ['z'])), ...times(20, () => g('z2', ['slaby'])),
        ...times(5, () => g('a', ['silny'])), ...times(5, () => g('silny', ['a'])),
        ...times(5, () => g('b', ['slaby'])), ...times(5, () => g('slaby', ['b']))
    ];
    const s = summarize(games);
    assert.ok(s.get('a').strength > s.get('b').strength);
});

test('tři šťastné hry nepředběhnou dlouhodobě dobrého hráče', () => {
    const games = [
        ...times(3, () => g('nahoda', 'bc')),
        ...times(30, () => g('dobry', 'bc')), ...times(10, () => g('b', ['dobry', 'c'])), ...times(10, () => g('c', ['dobry', 'b']))
    ];
    assert.equal(leaderboard(games, ['nahoda', 'dobry', 'b', 'c'])[0].id, 'dobry');
});

test('smazaný hráč není v žebříčku a málo her nestačí', () => {
    const games = [...times(3, () => g('a', 'b')), g('a', 'c')];
    assert.deepEqual(leaderboard(games, ['a', 'c']).map(r => r.id), ['a']);
});

test('skóre dne drží i hráče, který odešel', () => {
    assert.deepEqual(dayScore([g('a', 'b'), g('a', 'c')], ['a', 'c', 'd']).map(r => [r.id, r.wins]),
        [['a', 2], ['c', 0], ['d', 0], ['b', 0]]);
});

test('filtr období', () => {
    const games = [g('a', 'b', '2025-12-30'), g('a', 'b', '2026-01-02'), g('a', 'b', '2026-02-02')];
    assert.equal(filterPeriod(games, 'month', '2026-02-10').length, 1);
    assert.equal(filterPeriod(games, 'year', '2026-02-10').length, 2);
    assert.equal(filterPeriod(games, 'all', '2026-02-10').length, 3);
});

test('detail: série jde přes dny, hry bez hráče ji nepřeruší', () => {
    const games = [
        g('a', 'b', '2026-01-02', 1), g('a', 'b', '2026-01-01', 2), g('b', 'a', '2026-01-01', 1),
        g('b', 'c', '2026-01-02', 2), g('a', 'b', '2026-01-02', 3)
    ];
    const d = playerDetail(games, 'a');
    assert.equal(d.longest, 3);
    assert.deepEqual(d.best, { date: '2026-01-02', wins: 2, total: 2 });
    assert.deepEqual(d.trend.map(t => t.date), ['2026-01-01', '2026-01-02']);
});

test('po půlnoci pořád běží předchozí herní den', () => {
    assert.equal(gameDay(new Date(2026, 0, 1, 1, 30)), '2025-12-31');
    assert.equal(gameDay(new Date(2026, 0, 1, 5, 0)), '2026-01-01');
});

test('rozpětí obsahuje odhad a s počtem her se zužuje', () => {
    const block = [g('a', 'bc'), g('a', 'bc'), g('b', 'ac'), g('c', 'ab')];
    const few = strengthRange(block, 'a'), many = strengthRange(times(20, () => block).flat(), 'a');
    const s = summarize(block).get('a').strength;
    assert.ok(few.low < s && s < few.high);
    assert.ok(many.high / many.low < few.high / few.low);
    assert.equal(strengthRange(block, 'x'), null);
});

test('rozpětí odpovídá ručnímu výpočtu', () => {
    // Dva hráči, každý jedna výhra: síly 1, informace [[3.5, -.5], [-.5, 3.5]], rozptyl 3.5 / 12.
    const half = 1.96 * Math.sqrt(3.5 / 12);
    assert.deepEqual(strengthRange([g('a', 'b'), g('b', 'a')], 'a'),
        { low: Math.round(100 * Math.exp(-half)), high: Math.round(100 * Math.exp(half)) });
});
