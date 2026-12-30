/**
 * What price changes did to net worth each day.
 *
 * Worst failures pinned: the net worth history losing or changing a point because this record failed, a stretch
 * counted twice when two tabs take readings, and a change of ours (a setting, a version, a custom price) read as the
 * market moving.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ characterId: 'me', version: '1.0.0', store: new Map(), failUpdates: false }));

const storageMock = vi.hoisted(() => {
    const copy = (value) => (value === undefined ? undefined : structuredClone(value));
    const has = (key) => world.store.has(key);
    return {
        get: async (key, store, fallback) => (has(key) ? copy(world.store.get(key)) : fallback),
        tryGet: async (key) => ({ found: has(key), value: has(key) ? copy(world.store.get(key)) : null }),
        getMany: async (keys) => new Map(keys.map((key) => [key, copy(world.store.get(key)) ?? null])),
        tryGetMany: async (keys) =>
            new Map(keys.map((key) => [key, { found: has(key), value: copy(world.store.get(key)) ?? null }])),
        set: async (key, value) => {
            world.store.set(key, copy(value));
            return true;
        },
        updateMany: async (store, keys, mutate) => {
            await null;
            if (world.failUpdates) throw new Error('quota');
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, copy(world.store.get(key))])));
            for (const [key, value] of Object.entries(entries || {})) world.store.set(key, copy(value));
            return { values: {}, written: Object.keys(entries || {}) };
        },
        delete: async (key) => world.store.delete(key),
        getAllKeys: async () => [...world.store.keys()],
        tryGetAllKeys: async () => [...world.store.keys()],
        putAll: async () => 0,
        isQuotaExceeded: () => false,
    };
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => world.characterId } }));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
vi.mock('../../utils/script-version.js', () => ({ scriptVersion: () => world.version }));

const { default: networthHistory, seriesStore } = await import('./networth-history.js');
const { default: networthMovers } = await import('./networth-movers.js');
const { recordRepriced, repricedInWindow, REPRICED_PREFIX, REPRICED_STATE_PREFIX, RETENTION_DAYS } =
    await import('./networth-repriced.js');

const BOOTS = '/items/pathbreaker_boots_refined';
const MILK = '/items/milk';
const TOKEN = '/items/labyrinth_token';
const LAB = 'networth_includeLabyrinthTokens';
const SETTINGS = { networth_pricingMode: 'ask', [LAB]: true, 'rule:networth_includeLabyrinthTokens': 2 };
const { stripExcludedKeys } = await import('../../utils/full-backup.js');
const { attributeGoldSources, tradeCorrections } = await import('./gold-sources.js');
const HOUR = 3_600_000;
const NOON = new Date(2026, 11, 29, 12).getTime();

/** A held stack priced at `price` each; `offer` is the order book, by default an ask at that price */
const bag = (itemHrid, count, price, { level = 0, offer = { ask: price, bid: null }, ...rest } = {}) => ({
    itemHrid,
    enhancementLevel: level,
    count,
    value: count * price,
    quote: offer,
    ...rest,
});

/** An open sell listing of `count`, valued after the 4% fee, with coins waiting in it */
const selling = (itemHrid, count, price, { level = 0, coins = 0 } = {}) => ({
    itemHrid,
    enhancementLevel: level,
    isSell: true,
    count,
    value: count * price * 0.96 + coins,
    goods: { count, gross: count * price, net: count * price * 0.96, handedBack: false },
    quote: { ask: price, bid: null },
});

/** A calculation, in the calculator's shape */
function valued({
    bagged = [],
    worn = [],
    listed = [],
    houses = [],
    abilities = [],
    shrines = [],
    settings = {},
    out = {},
    ...more
}) {
    const left = { items: [], houses: [], abilities: [], guildShrines: [], ...out };
    const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
    const parts = {
        inventory: { value: sum(bagged, 'value'), breakdown: bagged },
        equipped: { value: sum(worn, 'value'), breakdown: worn },
        listings: { value: sum(listed, 'value'), breakdown: listed },
    };
    const fixed = {
        houses: { totalCost: sum(houses, 'cost'), breakdown: houses },
        abilities: { totalCost: sum(abilities, 'cost'), breakdown: abilities },
        abilityBooks: { totalCost: 0, breakdown: [] },
        guildShrines: { totalCost: sum(shrines, 'cost'), breakdown: shrines, known: true },
    };
    return {
        totalNetworth:
            sum(Object.values(parts), 'value') + sum(Object.values(fixed), 'totalCost') + (more.earnedCoins || 0),
        coins: more.earnedCoins || 0,
        excluded: { total: sum(left.items, 'value') + sum(left.houses, 'cost'), items: [] },
        excludedRows: left,
        currentAssets: parts,
        fixedAssets: fixed,
        valuation: { ...SETTINGS, ...settings },
        valuationFacts: {
            stamps: {
                customPrices: '[]',
                bench: '{}',
                capeBench: '{}',
                artisan: '[0]',
                chests: 'true',
                ...more.stamps,
            },
        },
        containersPending: more.containersPending === true,
    };
}

const read = (t, data, characterId = 'me', history = []) =>
    recordRepriced({ characterId, snapshot: { t, total: data.totalNetworth + data.excluded.total }, data, history });
/** A point whose marker put a figure on one change */
const marked = (t, id, from, to, step) => ({
    t,
    total: 0,
    marker: { changes: [{ id, from, to, step, stepCounted: step }], step, stepCounted: step, unseparated: [] },
});
const dayOf = (d = '2026-12-29', characterId = 'me') => world.store.get(`${REPRICED_PREFIX}_${characterId}_${d}`);
const points = (...rows) => rows.map(([t, total]) => ({ t, total }));

beforeEach(() => {
    Object.assign(world, { characterId: 'me', version: '1.0.0', failUpdates: false });
    world.store.clear();
});

describe('one stretch between two readings', () => {
    // [what, before, after, what the day's record says]
    test.each([
        [
            'a stack of three, and a +10 beside a +0 of the same item',
            { bagged: [bag(BOOTS, 3, 100), bag(BOOTS, 1, 342_000, { level: 10 })] },
            {
                bagged: [
                    bag(BOOTS, 3, 90),
                    bag(BOOTS, 1, 590_000, { level: 10, offer: { ask: 590_000, bid: 295_000 } }),
                ],
            },
            {
                sum: 247_970,
                top: [
                    [BOOTS, 10, 248_000, 342_000, 590_000, 1, 590_000, 295_000, 1, [0, 590_000]],
                    [BOOTS, 0, -30, 100, 90, 3, 90, null, 1, [0, 90]],
                ],
            },
        ],
        [
            'one item in the bag, worn and on sale: one line, the listed ones after the fee and without its coins',
            { bagged: [bag(BOOTS, 2, 1000)], worn: [bag(BOOTS, 1, 1000)], listed: [selling(BOOTS, 5, 1000)] },
            {
                bagged: [bag(BOOTS, 2, 1100)],
                worn: [bag(BOOTS, 1, 1100)],
                listed: [selling(BOOTS, 4, 1100, { coins: 960 })],
            },
            { sum: 684, top: [[BOOTS, 0, 684, 1000, 1100, 7, 1100, null, 1, [0, 1100]]] },
        ],
        [
            'units bought in the same hour as the price moved: only those held at both',
            { bagged: [bag(MILK, 10, 100)] },
            { bagged: [bag(MILK, 1000, 110)] },
            { sum: 100 },
        ],
        [
            'units moved without the price moving',
            { bagged: [bag(MILK, 10, 100)] },
            { bagged: [bag(MILK, 3, 100), bag(BOOTS, 1, 500)] },
            { sum: 0, moved: 0, top: [] },
        ],
        [
            'a price that vanished, and one that appeared',
            { bagged: [bag(MILK, 10, 100), bag(BOOTS, 2, 0)] },
            { bagged: [bag(MILK, 10, 0), bag(BOOTS, 2, 700)] },
            {
                sum: 0,
                apart: 400,
                gone: [
                    [BOOTS, 0, 1400, 0, 700],
                    [MILK, 0, -1000, 100, 0],
                ],
            },
        ],
        [
            'a bill that was a floor and now is whole',
            { bagged: [bag(BOOTS, 1, 400, { partial: true, offer: null })] },
            { bagged: [bag(BOOTS, 1, 900, { offer: null })] },
            { sum: 0, apart: 500 },
        ],
        [
            'a house, an ability that read more books and a shrine; a level bought is not a price',
            {
                houses: [
                    { hrid: '/house_rooms/dojo', level: 4, cost: 1000 },
                    { hrid: '/house_rooms/gym', level: 2, cost: 500 },
                ],
                abilities: [{ hrid: '/abilities/smite', books: 10, cost: 1000 }],
                shrines: [{ hrid: '/guild_buffs/force', level: 3, cost: 800, tokens: 0, unpriced: [] }],
            },
            {
                houses: [
                    { hrid: '/house_rooms/dojo', level: 4, cost: 900 },
                    { hrid: '/house_rooms/gym', level: 3, cost: 5000 },
                ],
                abilities: [{ hrid: '/abilities/smite', books: 20, cost: 2400 }],
                shrines: [{ hrid: '/guild_buffs/force', level: 3, cost: 850, tokens: 0, unpriced: [] }],
            },
            { sum: 150, moved: 3 },
        ],
        [
            'the pricing side changed: nothing in the stretch is the market',
            { bagged: [bag(MILK, 10, 100)] },
            { bagged: [bag(MILK, 10, 80)], settings: { networth_pricingMode: 'bid' } },
            { sum: 0, own: -200, why: ['settings'], apart: 0 },
        ],
        [
            'an include switch turned off: its rows are the marker step, the rest is still the market',
            { bagged: [bag(TOKEN, 10, 100), bag(MILK, 10, 100)] },
            { bagged: [bag(TOKEN, 10, 0), bag(MILK, 10, 105)], settings: { [LAB]: false } },
            { sum: 50, own: 0, apart: 0, stepped: -1000 },
            [LAB, true, false, -1000],
        ],
        [
            'a release that values more under a switch: the rows it adds are the marker step',
            {
                bagged: [bag('/items/seal_of_damage', 5, 100, { offer: null }), bag(MILK, 10, 100)],
                settings: { 'rule:networth_includeLabyrinthTokens': 1 },
            },
            { bagged: [bag('/items/seal_of_damage', 5, 40, { offer: null }), bag(MILK, 10, 105)] },
            { sum: 50, stepped: -300 },
            ['rule:networth_includeLabyrinthTokens', 1, 2, -300],
        ],
        [
            'new custom prices: an offer is still the market, a worked-out value is not',
            { bagged: [bag(MILK, 10, 100), bag(BOOTS, 1, 500, { offer: null })] },
            {
                bagged: [bag(MILK, 10, 105), bag(BOOTS, 1, 900, { offer: null })],
                stamps: { customPrices: '[["x",1]]' },
            },
            { sum: 50, own: 400, why: ['custom prices'] },
        ],
        [
            'new enhancing stats: only an enhanced item valued at its cost',
            { bagged: [bag(BOOTS, 1, 500, { level: 8, offer: null }), bag(BOOTS, 1, 70, { offer: null })] },
            {
                bagged: [bag(BOOTS, 1, 400, { level: 8, offer: null }), bag(BOOTS, 1, 90, { offer: null })],
                stamps: { bench: '{"level":2}' },
            },
            { sum: 20, own: -100, why: ['enhancing stats'] },
        ],
        [
            'a whole stack listed in the hour its price moved: the price before the fee, at what a listing counts',
            { bagged: [bag(BOOTS, 5, 1000)] },
            { listed: [selling(BOOTS, 5, 1500)] },
            { sum: 2400, loose: false },
        ],
        [
            'a listing taken back in the hour its price moved',
            { listed: [selling(BOOTS, 5, 1000)] },
            { bagged: [bag(BOOTS, 5, 1500)] },
            { sum: 2500, loose: false },
        ],
        [
            'what the player excluded, which the history total holds: an item and a house',
            { out: { items: [bag(BOOTS, 1, 300)], houses: [{ hrid: '/house_rooms/dojo', level: 4, cost: 1000 }] } },
            { out: { items: [bag(BOOTS, 1, 400)], houses: [{ hrid: '/house_rooms/dojo', level: 4, cost: 900 }] } },
            { sum: 0, up: 100, down: -100, loose: false },
        ],
        [
            'another Artisan bonus: an offer is still the market, a crafting cost is not',
            { bagged: [bag(MILK, 10, 100), bag('/items/task_badge', 5, 1000, { offer: null })] },
            {
                bagged: [bag(MILK, 10, 105), bag('/items/task_badge', 5, 888, { offer: null })],
                stamps: { artisan: '[0.112]' },
            },
            { sum: 50, own: -560, why: ['Artisan bonus'] },
        ],
    ])('%s', async (_what, before, after, expected, mark) => {
        await read(NOON, valued(before));
        await read(NOON + HOUR, valued(after), 'me', mark ? [marked(NOON + HOUR, ...mark)] : []);

        expect(dayOf()).toMatchObject({ from: NOON, through: NOON + HOUR, reads: 1, own: 0, apart: 0, ...expected });
    });
});

describe('across readings', () => {
    test('a day keeps adding up, with the first old price and the newest new one', async () => {
        for (const [i, price] of [100, 130, 90, 95].entries()) {
            await read(NOON + i * HOUR, valued({ bagged: [bag(MILK, 10, price)] }));
        }
        const steps = [0, 130, 1, 90, 2, 95];
        expect(dayOf()).toMatchObject({ sum: -50, reads: 3, times: [3600, 7200, 10_800] });
        expect(dayOf().top).toEqual([[MILK, 0, -50, 100, 95, 10, 95, null, 1, steps]]);
    });

    test('an update of the script keeps offers as the market and the rest apart', async () => {
        await read(NOON, valued({ bagged: [bag(MILK, 10, 100), bag(BOOTS, 1, 500, { offer: null })] }));
        world.version = '1.1.0';
        await read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 105), bag(BOOTS, 1, 900, { offer: null })] }));
        expect(dayOf()).toMatchObject({ sum: 50, own: 400, why: ['version'] });
    });

    test('the first reading ever makes no day, and local midnight starts a new one with the stretch across it', async () => {
        const late = new Date(2026, 11, 28, 23, 30).getTime();
        await read(late, valued({ bagged: [bag(MILK, 10, 100)] }));
        expect([...world.store.keys()]).toEqual([`${REPRICED_STATE_PREFIX}_me`]);

        await read(late + HOUR, valued({ bagged: [bag(MILK, 10, 120)] }));
        await read(late + 2 * HOUR, valued({ bagged: [bag(MILK, 10, 121)] }));

        expect(dayOf('2026-12-28')).toBeUndefined();
        expect(dayOf()).toMatchObject({ from: late, sum: 210, reads: 2 });
    });

    test('a reading that could not price the chests is left out, and the next one spans it', async () => {
        await read(NOON, valued({ bagged: [bag(MILK, 10, 100)] }));
        await read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 0)], containersPending: true }));
        await read(NOON + 2 * HOUR, valued({ bagged: [bag(MILK, 10, 110)] }));
        expect(dayOf()).toMatchObject({ from: NOON, reads: 1, sum: 100, apart: 0 });
    });

    test('two tabs taking readings share one chain, so no stretch counts twice', async () => {
        const at = (price) => valued({ bagged: [bag(MILK, 10, price)] });
        await read(NOON, at(100));
        // The second tab's reading is asked for first and lands last
        await Promise.all([read(NOON + HOUR + 5, at(110)), read(NOON + HOUR, at(110))]);
        await read(NOON + 2 * HOUR, at(120));
        expect(dayOf().sum).toBe(200);
    });

    test('a state lost during the day leaves the fuller record of it', async () => {
        for (const [i, price] of [100, 110, 120].entries()) {
            await read(NOON + i * HOUR, valued({ bagged: [bag(MILK, 10, price)] }));
        }
        world.store.delete(`${REPRICED_STATE_PREFIX}_me`);
        await read(NOON + 3 * HOUR, valued({ bagged: [bag(MILK, 10, 120)] }));
        await read(NOON + 4 * HOUR, valued({ bagged: [bag(MILK, 10, 125)] }));
        expect(dayOf()).toMatchObject({ through: NOON + 2 * HOUR, sum: 200 });
    });

    test('a stored state that cannot be read starts again instead of failing every hour', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const milk = { [`${MILK}|0`]: null };
        world.store.set(`${REPRICED_STATE_PREFIX}_me`, { v: 1, cid: 'me', t: NOON, settings: SETTINGS, rows: milk });
        world.store.get(`${REPRICED_STATE_PREFIX}_me`).day = { d: '2026-12-29', items: null };
        await read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 100)] }));
        await read(NOON + 2 * HOUR, valued({ bagged: [bag(MILK, 10, 110)] }));
        expect(dayOf()).toMatchObject({ from: NOON + HOUR, sum: 100 });
        warn.mockRestore();
    });

    test('a character switch while a reading is being stored keeps the two apart', async () => {
        await read(NOON, valued({ bagged: [bag(MILK, 10, 100)] }));
        const storing = read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 110)] }));
        world.characterId = 'alt';
        await read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 900)] }), 'alt');
        await storing;
        // A reading left over from the character before is not this one's
        expect(await read(NOON + 2 * HOUR, valued({ bagged: [] }), 'me')).toBe(false);

        expect(dayOf()).toMatchObject({ cid: 'me', sum: 100 });
        expect(dayOf('2026-12-29', 'alt')).toBeUndefined();
        expect(world.store.get(`${REPRICED_STATE_PREFIX}_alt`)).toMatchObject({ cid: 'alt', t: NOON + HOUR });
    });

    test('days past the window go when a new day starts, and nobody else’s', async () => {
        const old = `${REPRICED_PREFIX}_me_2026-08-01`;
        const kept = [`${REPRICED_PREFIX}_alt_2026-08-01`, 'networthSeries_me_2026-08', 'networthMovers_me_1'];
        for (const key of [old, ...kept, `${REPRICED_PREFIX}_me_2026-12-28`]) world.store.set(key, { v: 1 });
        await read(NOON, valued({ bagged: [bag(MILK, 10, 100)] }));
        await read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 110)] }));
        expect(RETENTION_DAYS).toBeLessThan(120);
        expect(world.store.has(old)).toBe(false);
        for (const key of kept) expect(world.store.has(key), key).toBe(true);
    });

    test('the price after each reading is kept for the newest 31 days, and the day itself for longer', async () => {
        const key = (d) => `${REPRICED_PREFIX}_me_${d}`;
        const row = [MILK, 0, 300, 100, 130, 10, 130, null, 1];
        const record = { v: 1, cid: 'me', sum: 300, times: [3600], top: [[...row, [0, 130]]] };
        for (const d of ['2026-11-20', '2026-12-10', '2026-12-28']) world.store.set(key(d), { ...record, d });
        await read(NOON, valued({ bagged: [bag(MILK, 10, 100)] }));
        await read(NOON + HOUR, valued({ bagged: [bag(MILK, 10, 110)] }));
        const { times: _times, ...short } = record;
        expect(world.store.get(key('2026-11-20'))).toEqual({ ...short, d: '2026-11-20', top: [row] });
        expect(world.store.get(key('2026-12-10'))).toEqual({ ...record, d: '2026-12-10' });
    });

    test('a switch that moved more items than are kept says so, also once the prices are dropped', async () => {
        const many = (price, side) =>
            valued({
                bagged: Array.from({ length: 25 }, (_, i) => bag(`/items/thing_${i}`, i + 1, price)),
                settings: { networth_pricingMode: side },
            });
        await read(NOON, many(100, 'ask'));
        await read(NOON + HOUR, many(150, 'bid'));
        const seen = async () => (await repricedInWindow({ from: NOON, to: NOON + HOUR, now: NOON + HOUR })).prices[0];
        expect(dayOf()).toMatchObject({ moved: 0, top: [], unlisted: 5 });
        const kept = await seen();
        expect(kept).toMatchObject({ whole: false });
        expect(kept.items).toHaveLength(20);
        expect(kept.items[0]).toMatchObject({ hrid: '/items/thing_24', steps: [{ oldPrice: 100, newPrice: 150 }] });
        for (const field of ['times', 'paths', 'unlisted']) delete dayOf()[field];
        expect(await seen()).toMatchObject({ whole: false, items: [] });
    });

    test('a day another build added readings to keeps no prices after each reading', async () => {
        for (const [i, price] of [100, 110, 120].entries()) {
            await read(NOON + i * HOUR, valued({ bagged: [bag(MILK, 10, price)] }));
            const state = world.store.get(`${REPRICED_STATE_PREFIX}_me`);
            if (i === 1) state.day.times = [1800];
        }
        expect(dayOf()).toMatchObject({ sum: 200, reads: 2 });
        expect(dayOf()).not.toHaveProperty('times');
    });

    test('a restored backup does not count again the days it was made before', async () => {
        const at = (price) => valued({ bagged: [bag(MILK, 10, price)] });
        const DAY = 24 * HOUR;
        await read(NOON - 3 * DAY, at(100));
        await read(NOON - 3 * DAY + HOUR, at(100));
        const backup = stripExcludedKeys('networthHistory', structuredClone(Object.fromEntries(world.store)));
        await read(NOON - 2 * DAY, at(110));
        await read(NOON - DAY, at(120));
        // A restore writes the keys it holds and leaves the others
        for (const [key, value] of Object.entries(backup)) world.store.set(key, value);
        await read(NOON, at(130));

        const { totals } = await repricedInWindow({ from: NOON - 2 * DAY, to: NOON });
        expect(totals.repriced).toBe(300);
    });

    test('a record that begins before the one ahead of it ends is left out', async () => {
        const at = (price) => valued({ bagged: [bag(MILK, 10, price)] });
        const DAY = 24 * HOUR;
        for (const [i, price] of [100, 110, 120, 130].entries()) await read(NOON - (3 - i) * DAY, at(price));
        const today = `${REPRICED_PREFIX}_me_2026-12-29`;
        world.store.set(today, { ...world.store.get(today), from: NOON - 3 * DAY, sum: 300 });

        const series = points([NOON - DAY, 1200], [NOON, 1300]);
        const { days, totals } = await repricedInWindow({ from: NOON - HOUR, to: NOON, series });
        expect(days).toEqual([{ day: '2026-12-29', state: 'missing' }]);
        expect(totals).toMatchObject({ repriced: 0, missingDays: ['2026-12-29'], split: null });
    });

    test('a clock far ahead for one reading empties nothing, and one a day ahead does not hide the real day', async () => {
        const at = (price) => valued({ bagged: [bag(MILK, 10, price)] });
        const DAY = 24 * HOUR;
        for (let i = 5; i >= 0; i -= 1) await read(NOON - i * DAY, at(100 + 5 - i));
        const before = [...world.store.keys()];
        await read(NOON + 200 * DAY, at(105));
        await read(NOON + 200 * DAY + HOUR, at(105));
        expect([...world.store.keys()]).toEqual(expect.arrayContaining(before));

        await read(NOON + HOUR, at(105));
        await read(NOON + DAY, at(105));
        for (let i = 2; i <= 23; i += 1) await read(NOON + i * HOUR, at(i < 12 ? 105 : 150));
        expect(dayOf('2026-12-30')).toMatchObject({ through: NOON + 23 * HOUR, sum: 450 });
    });

    test('a full day and a full state stay small', async () => {
        const many = (price) =>
            valued({
                bagged: Array.from({ length: 700 }, (_, i) =>
                    bag(`/items/pathbreaker_boots_refined_${i}`, 1234, 100_000_000 + i + price * (i % 2 ? 1e6 : -1e6), {
                        level: 10,
                    })
                ),
            });
        for (let i = 0; i <= 24; i += 1) await read(NOON + (i - 12.5) * HOUR, many(i));
        const bytes = (key) => JSON.stringify(world.store.get(key)).length;
        expect(dayOf().top).toHaveLength(40);
        expect(dayOf().moved).toBe(700);
        expect(bytes(`${REPRICED_PREFIX}_me_2026-12-29`)).toBeLessThan(20_000);
        expect(bytes(`${REPRICED_STATE_PREFIX}_me`)).toBeLessThan(450_000);
    });
});

describe('beside the net worth history', () => {
    const take = async (t, data) => {
        vi.setSystemTime(t);
        networthHistory.networthFeature = { currentData: data };
        await networthHistory.takeSnapshot();
        await vi.advanceTimersByTimeAsync(0);
    };

    beforeEach(() => {
        vi.useFakeTimers();
        seriesStore.forget();
        networthHistory.history = [];
        networthHistory.detailHistory = [];
        networthHistory.characterId = 'me';
    });

    afterEach(() => {
        networthHistory.disable();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('a reading of the history feeds the day, and the window splits its change exactly', async () => {
        await take(NOON - 24 * HOUR, valued({ bagged: [bag(MILK, 10, 100)] }));
        await take(NOON, valued({ bagged: [bag(MILK, 10, 150), bag(BOOTS, 1, 70)], earnedCoins: 30 }));

        const day = new Date(2026, 11, 29).getTime();
        const result = await repricedInWindow({ from: day, to: NOON, series: networthHistory.getHistory() });

        expect(result).toMatchObject({ state: 'ok', characterId: 'me' });
        const split = { net: 600, repriced: 500, settingChange: 0, own: 0, apart: 0, rest: 100, exact: true };
        expect(result.days).toMatchObject([{ day: '2026-12-29', state: 'recorded', coversDays: 1, split }]);
        expect(result.totals).toMatchObject({ repriced: 500, missingDays: [], split });
    });

    // [what, the settings changed, the token's value after, the marker has the reading before, split]
    test.each([
        [
            'the pricing side',
            { networth_pricingMode: 'bid' },
            90,
            true,
            { own: -100 + 50, settingChange: 0, repriced: 0 },
        ],
        ['an include switch', { [LAB]: false }, 0, true, { own: 0, settingChange: -1000, repriced: 50 }],
        [
            'one the marker could not measure',
            { [LAB]: false },
            0,
            false,
            { own: -1000, settingChange: 0, repriced: 50 },
        ],
    ])(
        '%s changed: every part counted once, and the rest is what was earned',
        async (_what, settings, token, measured, parts) => {
            await networthMovers.load('me');
            await take(NOON - 24 * HOUR, valued({ bagged: [bag(TOKEN, 10, 100), bag(MILK, 10, 100)] }));
            if (!measured) networthMovers.last = null;
            await take(
                NOON,
                valued({ bagged: [bag(TOKEN, 10, token), bag(MILK, 10, 105)], settings, earnedCoins: 30 })
            );

            const day = new Date(2026, 11, 29).getTime();
            const { totals } = await repricedInWindow({ from: day, to: NOON, series: networthHistory.getHistory() });
            expect(totals.split).toEqual({
                net: token * 10 - 1000 + 50 + 30,
                apart: 0,
                rest: 30,
                exact: true,
                ...parts,
            });
        }
    );

    test('a night with nothing moving still splits exactly, though the history drops its middle points', async () => {
        const evening = new Date(2026, 11, 28, 21).getTime();
        for (let i = 0; i < 8; i += 1) await take(evening + i * HOUR, valued({ bagged: [bag(MILK, 10, 100)] }));
        await take(evening + 8 * HOUR, valued({ bagged: [bag(MILK, 10, 110)] }));

        const day = new Date(2026, 11, 29).getTime();
        const series = networthHistory.getHistory();
        expect(series).toHaveLength(3);
        const { days } = await repricedInWindow({ from: day, to: evening + 8 * HOUR, series });
        expect(days[0].split).toMatchObject({ net: 100, repriced: 100, rest: 0, exact: true });
    });

    test('a failed write of it leaves the point in the history', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        world.failUpdates = true;
        await take(NOON, valued({ bagged: [bag(MILK, 10, 100)] }));
        expect(networthHistory.history).toMatchObject([{ t: NOON, total: 1000 }]);
        expect(dayOf()).toBeUndefined();
    });
});

describe('a split is called exact only when nothing went unseen', () => {
    const DAY = 24 * HOUR;
    const shrine = (cost) =>
        valued({
            bagged: [bag(MILK, 1, 100)],
            shrines: cost ? [{ hrid: '/guild_buffs/force', level: 3, cost, tokens: 0, unpriced: [] }] : [],
        });
    const token = (price, on) => valued({ bagged: [bag(TOKEN, 10, price)], settings: { [LAB]: on } });
    const splitOf = async (series) =>
        (await repricedInWindow({ from: new Date(2026, 11, 29).getTime(), to: NOON + HOUR, series })).totals.split;

    test('shrines missing from one reading are compared when they are back', async () => {
        await read(NOON - DAY, shrine(1000));
        await read(NOON, shrine(0));
        const gone = points([NOON - DAY, 1100], [NOON, 100]);
        expect(await splitOf(gone)).toMatchObject({ repriced: 0, rest: -1000, exact: false });
        await read(NOON + HOUR, shrine(1200));
        const back = [...gone, { t: NOON + HOUR, total: 1300 }];
        expect(await splitOf(back)).toMatchObject({ net: 200, repriced: 200, rest: 0, exact: true });
    });

    test('a total holding what no row does', async () => {
        const hidden = (value) => ({
            ...valued({ bagged: [bag(MILK, 1, 100)] }),
            excluded: { total: value, items: [] },
        });
        await read(NOON - DAY, hidden(1000));
        await read(NOON, hidden(1300));
        expect(await splitOf(points([NOON - DAY, 1100], [NOON, 1400]))).toMatchObject({ rest: 300, exact: false });
    });

    test('a switch marked on a reading this record passed over: its rows are named, not earned', async () => {
        const marker = {
            changes: [{ id: LAB, from: true, to: false }],
            step: null,
            stepCounted: null,
            unseparated: [LAB],
        };
        const series = [
            { t: NOON - DAY, total: 1000 },
            { t: NOON, total: 0, marker },
            { t: NOON + HOUR, total: 0 },
        ];
        await read(NOON - DAY, token(100, true));
        await read(NOON, { ...token(0, false), containersPending: true }, 'me', series.slice(0, 2));
        await read(NOON + HOUR, token(0, false), 'me', series);
        expect(await splitOf(series)).toMatchObject({ settingChange: 0, own: -1000, rest: 0 });
    });

    // Readings are [hours from noon on the 29th, units, price, coins, pricing side], trades [hours, units, price], sold below 0
    test.each([
        [
            'bought on the 28th, jumped on the 29th',
            [
                [-48, 0, 100, 5000],
                [-24, 10, 100, 4000],
                [0, 10, 200, 4000],
            ],
            [[-25, 10, 100]],
            200,
            1000,
            0,
        ],
        [
            'held 100, jumped, then bought 10 at 150',
            [
                [-24, 100, 100, 5000],
                [0, 100, 200, 5000],
                [1, 110, 200, 3500],
            ],
            [[0.5, 10, 150]],
            200,
            0,
            0,
        ],
        [
            'bought and sold within the hour, then the rest jumped',
            [
                [-24, 100, 100, 5000],
                [0, 100, 100, 5248],
                [1, 100, 200, 5248],
            ],
            [
                [-0.8, 10, 100],
                [-0.6, -10, 130],
            ],
            200,
            0,
            0,
        ],
        [
            'sold out after a rise, and bought again at another price before the next',
            [
                [-24, 5, 90, 5000],
                [0, 5, 100, 5000],
                [1, 0, 0, 5480],
                [2, 10, 200, 3480],
                [3, 10, 210, 3480],
            ],
            [
                [0.5, -5, 100],
                [1.5, 10, 200],
            ],
            210,
            // 10 bought at 200, less 5 sold at 100
            10 * 10 - 5 * 110,
            0,
        ],
        [
            'bought, then the pricing side switched, with no move that day',
            [
                [-48, 0, 50, 5000],
                [-24, 10, 50, 4500],
                [0, 10, 100, 4500, 'bid'],
            ],
            [[-25, 10, 50]],
            100,
            500,
            0,
        ],
        [
            'bought, then the pricing side switched, and a rise after it',
            [
                [-48, 0, 50, 5000],
                [-24, 10, 50, 4500],
                [-1, 10, 100, 4500, 'bid'],
                [0, 10, 110, 4500, 'bid'],
            ],
            [[-25, 10, 50]],
            110,
            600,
            0,
        ],
        [
            'fell, then bought 10 at 120',
            [
                [-24, 100, 200, 5000],
                [0, 100, 100, 5000],
                [1, 110, 100, 3800],
            ],
            [[0.5, 10, 120]],
            100,
            0,
            0,
        ],
    ])('the gold attribution of the same change: %s', async (_name, readings, trades, today, overlap, rest) => {
        const series = [];
        for (const [hours, units, price, earnedCoins, side = 'ask'] of readings) {
            const settings = { networth_pricingMode: side };
            const data = valued({ bagged: units > 0 ? [bag(BOOTS, units, price)] : [], earnedCoins, settings });
            await read(NOON + hours * HOUR, data);
            series.push({ t: NOON + hours * HOUR, total: data.totalNetworth });
        }
        const tradeFills = trades.map(([hours, units, price]) => ({
            t: NOON + hours * HOUR,
            side: units > 0 ? 'buy' : 'sell',
            itemHrid: BOOTS,
            quantity: Math.abs(units),
            price,
            coins: Math.abs(units) * price * (units > 0 ? 1 : 0.96),
        }));
        const attribute = async (from, to) => {
            const window = {
                from: new Date(2026, 11, from).getTime(),
                to: new Date(2026, 11, to, 23).getTime(),
                series,
            };
            const repriced = await repricedInWindow({ ...window, now: NOON + 2 * HOUR });
            return attributeGoldSources({ ...window, price: () => today, tradeFills, repriced });
        };
        const { totals, days } = await attribute(28, 29);
        expect(totals.parts).toMatchObject({ overlap, notExplained: rest, unsure: 0, exact: true });
        // Looked at alone, each day says what its line in the longer window says, and they add up to it
        for (const [i, day] of [28, 29].entries()) {
            expect((await attribute(day, day)).days[0].parts).toEqual(days[i].parts);
        }
        for (const key of ['earned', 'moved', 'overlap', 'notExplained']) {
            expect(days.reduce((sum, { parts }) => sum + (parts?.[key] ?? 0), 0)).toBe(totals.parts[key]);
        }
        expect(days.every(({ parts }) => (parts?.notExplained ?? 0) === 0)).toBe(true);
    });

    test('a marker that did not reach the saved history', async () => {
        const series = [
            { t: NOON - DAY, total: 1000 },
            { ...marked(NOON, LAB, true, false, -1000), total: 0 },
        ];
        await read(NOON - DAY, token(100, true));
        await read(NOON, token(0, false), 'me', series);
        expect(await splitOf(series)).toMatchObject({ settingChange: -1000, rest: 0, exact: true });
        const { marker: _lost, ...unmarked } = series[1];
        expect(await splitOf([series[0], unmarked])).toMatchObject({ settingChange: 0, rest: -1000, exact: false });
    });
});

describe('a window of days', () => {
    const at = (month, date, hour = 12) => new Date(2026, month - 1, date, hour).getTime();
    const window = (series) => repricedInWindow({ from: at(12, 25, 0), to: at(12, 29, 23), series });

    test('says which days have no record, which were covered later, and what the odd ask is', async () => {
        const boots = (price, bid) =>
            valued({ bagged: [bag(BOOTS, 1, price, { level: 10, offer: { ask: price, bid } })] });
        await read(at(12, 26), boots(300, 290));
        await read(at(12, 26, 18), boots(342, 290));
        // Closed for two days on this device; another one took the reading of the 27th
        await read(at(12, 29), boots(590, 295));

        const series = points([at(12, 25), 1000], [at(12, 26, 18), 1042], [at(12, 27), 1100], [at(12, 29), 1400]);
        const { days, totals } = await window(series);

        expect(days.map((day) => day.state)).toEqual([
            'missing',
            'recorded',
            'in-a-later-day',
            'no-reading',
            'recorded',
        ]);
        expect(days[4]).toMatchObject({ coversDays: 3, repriced: 248 });
        expect(days[4].movers).toEqual([
            {
                hrid: BOOTS,
                level: 10,
                kind: 'item',
                change: 248,
                oldPrice: 342,
                newPrice: 590,
                units: 1,
                ask: 590,
                bid: 295,
                restsOnAsk: true,
                oddAsk: true,
            },
        ]);
        expect(days[1].movers[0].oddAsk).toBe(false);
        // The change of the 29th alone runs from the other device's reading: this record covers more than that
        expect(days[4].split.exact).toBe(false);
        // The history starts on the 25th, so it is measured from there, and the record from the 26th on
        expect(totals).toMatchObject({ repriced: 290, missingDays: [], recordedSince: at(12, 26) });
        expect(totals.movers).toMatchObject([{ change: 290, oldPrice: 300, newPrice: 590 }]);
        expect(totals.split).toMatchObject({ net: 400, rest: 110, exact: false });
    });

    // Readings are [units, price, pricing side], the first on the 28th; `steps` is every price it went through
    test.each([
        [
            'most sold before a fall',
            [
                [10, 100],
                [10, 200],
                [1, 200],
                [1, 50],
            ],
            850,
            null,
            [100, 200, 50],
        ],
        [
            'a switch of the pricing side between two rises',
            [
                [10, 100],
                [10, 110],
                [10, 50, 'bid'],
                [10, 55, 'bid'],
            ],
            150,
            null,
            [100, 110, 50, 55],
        ],
        [
            'two rises',
            [
                [3, 100],
                [3, 110],
                [3, 130],
            ],
            90,
            [100, 130],
            [100, 110, 130],
        ],
        [
            'two rises, in a record that kept the day’s prices only',
            [
                [3, 100],
                [3, 110],
                [3, 130],
            ],
            90,
            [100, 130],
            [100, 130],
            true,
        ],
    ])(
        'a mover has no two prices where they contradict it: %s',
        async (_name, readings, change, shown, path, short) => {
            for (const [i, [units, price, side = 'ask']] of readings.entries()) {
                const offer = { ask: side === 'ask' ? price : 110, bid: side === 'bid' ? price : 50 };
                const settings = { networth_pricingMode: side };
                await read(
                    i === 0 ? at(12, 28) : at(12, 29, 8 + i),
                    valued({ bagged: [bag(BOOTS, units, price, { offer })], settings })
                );
            }
            // As a build of one day wrote it
            if (short) dayOf().top[0][9] = 30;
            const { days, totals, prices } = await window([]);
            const [oldPrice, newPrice] = shown || [null, null];
            for (const { movers } of [days[4], totals]) expect(movers).toMatchObject([{ change, oldPrice, newPrice }]);
            const { steps } = prices.at(-1).items[0];
            expect([steps[0].oldPrice, ...steps.map((step) => step.newPrice)]).toEqual(path);
            expect(steps[0].from).toBe(at(12, 28));
            expect(steps.at(-1).through).toBe(at(12, 29, 7 + readings.length));
        }
    );

    // [what, first recorded reading, minutes until the next, the reading the window is measured from, now, said]
    const noon = at(12, 29);
    const midnight = at(12, 29, 0);
    test.each([
        ['3 minutes', noon, 3, at(12, 26), noon + HOUR, { recordedSince: noon, tooShort: true, pending: true }],
        ['the same, seen a day later', noon, 3, at(12, 26), at(12, 30), { tooShort: true, pending: false }],
        ['an hour', noon, 60, at(12, 26), noon + HOUR, { recordedSince: noon, tooShort: false, pending: false }],
        ['nothing yet', noon, 0, at(12, 26), noon + HOUR, { recordedSince: null, tooShort: false, pending: true }],
        [
            '3 minutes, which is all of it',
            midnight - 60_000,
            3,
            midnight - 60_000,
            noon,
            { recordedSince: null, tooShort: false, pending: false },
        ],
    ])('says since when prices are recorded: %s', async (_name, start, minutes, open, now, said) => {
        const data = (price) => valued({ bagged: [bag(MILK, 10, price)] });
        await read(start, data(100));
        const end = start + minutes * 60_000;
        if (minutes > 0) await read(end, data(101));
        const series = points([open, open === start ? 1000 : 900], [end, 1010]);
        const { totals } = await repricedInWindow({ from: at(12, 23, 0), to: at(12, 29, 23), series, now });
        expect(totals).toMatchObject(said);
    });

    // Ten bought at 100 before the price went to 150 and back within the day; it is 200 since the day after
    test.each([
        ['is known', null, { coins: 1000, unsure: 0, unseen: 0 }],
        ['is not known from a record that did not keep it', [1, 150, 2, 100], { coins: 500, unsure: 0, unseen: 1000 }],
    ])('the price before a rise and an equal fall %s', async (_name, stored, expected) => {
        const readings = [
            [8, 1, 100],
            [9, 11, 100],
            [10, 11, 150],
            [11, 11, 100],
            [36, 11, 200],
        ];
        for (const [hour, units, price] of readings) {
            await read(at(12, 28, hour), valued({ bagged: [bag(MILK, units, price)] }));
        }
        const record = dayOf('2026-12-28');
        expect(record).toMatchObject({ top: [], paths: [[MILK, 0, expect.any(Array)]] });
        if (stored) record.paths[0][2] = stored;
        const t = at(12, 28, 8) + HOUR / 2;
        const bought = { t, side: 'buy', itemHrid: MILK, enhancementLevel: 0, quantity: 10, price: 100 };
        const { prices } = await window([]);
        const corrections = tradeCorrections([bought], prices, () => 200, at(12, 28, 0));
        expect(corrections.get('2026-12-28')).toMatchObject(expected);
    });

    test('a character switch while reading answers nothing', async () => {
        await read(at(12, 28), valued({ bagged: [bag(MILK, 10, 100)] }));
        const reading = window([]);
        world.characterId = 'alt';
        expect(await reading).toMatchObject({ state: 'stale', days: [], totals: null });
    });
});

/** Seeded, so that a failure comes back */
const randomOf = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('weeks of trading at random', () => {
    /** Prices jump, items are bought and sold near the price of the moment; what the trades earned is known exactly */
    const tradedWeek = async (seed) => {
        world.store.clear();
        const random = randomOf(seed);
        const spread = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
        const start = new Date(2026, 11, 7).getTime();
        const window = { from: start + 24 * HOUR, to: start + 8 * 24 * HOUR - 1 };
        const items = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) => ({
            hrid: `/items/thing_${i}`,
            level: i === 1 ? 10 : 0,
            price: Math.round(1000 * Math.exp(3 * random())),
            units: Math.floor(random() * 50),
        }));
        let earnedCoins = 1e6;
        let earned = 0;
        const tradeFills = [];
        const series = [];
        for (let hour = 0; hour <= 8 * 24; hour += 1) {
            const t = start + hour * HOUR - (hour === 8 * 24 ? 1000 : 0);
            const held = items.filter(({ units }) => units > 0);
            const bagged = held.map(({ hrid, units, price, level }) => bag(hrid, units, price, { level }));
            const data = valued({ bagged, earnedCoins });
            await read(t, data);
            series.push({ t, total: data.totalNetworth });
            for (const item of hour < 8 * 24 ? items : []) {
                for (const part of [0.2, 0.5, 0.8]) {
                    const kind = random();
                    if (kind < 0.02) item.price = Math.max(1, Math.round(item.price * Math.exp(0.2 * spread())));
                    if (kind < 0.02 || kind > 0.06) continue;
                    const side = kind < 0.04 ? 'buy' : 'sell';
                    const wanted = 1 + Math.floor(random() * 20);
                    const quantity = side === 'buy' ? wanted : Math.min(wanted, item.units);
                    if (quantity === 0) continue;
                    const price = Math.max(1, Math.round(item.price * (0.95 + 0.1 * random())));
                    const coins = Math.round(price * quantity * (side === 'buy' ? 1 : 0.96));
                    const sign = side === 'buy' ? 1 : -1;
                    item.units += sign * quantity;
                    earnedCoins -= sign * coins;
                    const at = t + part * HOUR;
                    if (at >= window.from) earned += sign * (item.price * quantity - coins);
                    const { hrid: itemHrid, level: enhancementLevel } = item;
                    tradeFills.push({ t: at, side, itemHrid, enhancementLevel, quantity, price, coins });
                }
            }
        }
        const price = (hrid, level = 0) => items.find((i) => i.hrid === hrid && i.level === level)?.price ?? null;
        const repriced = await repricedInWindow({ ...window, series, now: window.to });
        return { earned, ...attributeGoldSources({ ...window, series, price, tradeFills, repriced }) };
    };

    test('the days add up, and what is earned comes far closer than without the correction', async () => {
        let error = 0;
        let uncorrected = 0;
        for (let seed = 1; seed <= 40; seed += 1) {
            const { earned, days, totals } = await tradedWeek(seed * 7919);
            const { parts } = totals;
            for (const key of ['net', 'earned', 'moved', 'overlap', 'notExplained']) {
                const sum = days.reduce((total, day) => total + day.parts[key], 0);
                expect(Math.abs(sum - parts[key]), `${key}, seed ${seed}`).toBeLessThan(1);
            }
            error += Math.abs(parts.earned - parts.overlap - earned);
            uncorrected += Math.abs(parts.earned - earned);
        }
        expect(uncorrected).toBeGreaterThan(1e6);
        expect(error).toBeLessThan(uncorrected / 5);
    });
});
