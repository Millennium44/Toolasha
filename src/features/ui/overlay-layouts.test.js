/**
 * Named overlay layouts.
 *
 * The map operations are where the mistakes live — an overwrite that appends
 * instead of replacing, a delete that silently misses because the name had a
 * trailing space — so they are tested directly, and the storage round trip is
 * tested against a map held in memory rather than against IndexedDB.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { spanFor, MAX_SPAN } from '../../utils/overlay-flow.js';

const store = vi.hoisted(() => ({ data: new Map(), fail: false, unavailable: false }));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            if (store.fail) throw new Error('storage is down');
            if (store.unavailable) return null;
            return store.data.has(key)
                ? { found: true, value: JSON.parse(JSON.stringify(store.data.get(key))) }
                : { found: false, value: null };
        },
        set: async (key, value) => {
            if (store.fail) throw new Error('storage is down');
            if (store.unavailable) return false;
            store.data.set(key, JSON.parse(JSON.stringify(value)));
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char1', getCurrentCharacterGameMode: () => 'standard' },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const {
    normalizeName,
    layoutNames,
    putLayout,
    removeLayout,
    liveLayouts,
    mergeLayoutMaps,
    loadLayouts,
    saveLayout,
    deleteLayout,
    getLayout,
    flushLayoutWrites,
    LAYOUTS_KEY,
    MAX_NAME_LENGTH,
    ACTIVITY,
    PRESET_LAYOUTS,
    PRESET_SUFFIX,
    presetNames,
    presetFile,
    presetSpans,
    presetDesignedColumns,
    wideSpans,
    isPreset,
    offeredLayouts,
    layoutForActivity,
    freshSwitchState,
    decideAutoSwitch,
    pauseForManualChoice,
    SWITCH_STABILITY_MS,
} = await import('./overlay-layouts.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');

/**
 * A stand-in for what `toOPanelConfig` produces.
 * @param {string[]} order - Row keys
 * @returns {Object}
 */
function file(order) {
    return { config: { order }, toolasha: { version: 1, settings: { order } } };
}

beforeEach(async () => {
    store.data.clear();
    store.fail = false;
    store.unavailable = false;
    vi.restoreAllMocks();
    // The record keeps the map it last read; start each test from an empty,
    // read-back one
    await loadLayouts();
});

describe('names', () => {
    test('trimmed, collapsed and capped', () => {
        expect(normalizeName('  Dungeon  ')).toBe('Dungeon');
        expect(normalizeName('Market\t \n runs')).toBe('Market runs');
        expect(normalizeName('x'.repeat(MAX_NAME_LENGTH + 20))).toHaveLength(MAX_NAME_LENGTH);
    });

    test('nothing usable is not a name', () => {
        expect(normalizeName('   ')).toBe('');
        expect(normalizeName(null)).toBe('');
        expect(normalizeName(42)).toBe('');
    });
});

describe('the map', () => {
    test('adding does not touch the map handed in', () => {
        const before = {};
        const after = putLayout(before, 'Dungeon', file(['dps']));

        expect(before).toEqual({});
        expect(layoutNames(after)).toEqual(['Dungeon']);
    });

    test('the same name replaces rather than appends', () => {
        let map = putLayout({}, 'Dungeon', file(['dps']));
        map = putLayout(map, 'Dungeon', file(['coins', 'luck']));

        expect(layoutNames(map)).toEqual(['Dungeon']);
        expect(map.Dungeon.file.config.order).toEqual(['coins', 'luck']);
    });

    test('a name with stray whitespace lands on the same entry', () => {
        let map = putLayout({}, 'Dungeon', file(['dps']));
        map = putLayout(map, '  Dungeon ', file(['luck']));

        expect(layoutNames(map)).toEqual(['Dungeon']);
        expect(removeLayout(map, ' Dungeon')).toEqual({});
    });

    test('an unusable name saves nothing', () => {
        expect(putLayout({}, '   ', file(['dps']))).toEqual({});
        expect(putLayout({}, 'Dungeon', null)).toEqual({});
    });

    test('deleting a name that is not there changes nothing', () => {
        const map = putLayout({}, 'Dungeon', file(['dps']));
        expect(layoutNames(removeLayout(map, 'Market'))).toEqual(['Dungeon']);
    });

    test('names come back sorted', () => {
        let map = putLayout({}, 'Market', file([]));
        map = putLayout(map, 'Dungeon', file([]));
        map = putLayout(map, 'alchemy', file([]));

        expect(layoutNames(map)).toEqual(['alchemy', 'Dungeon', 'Market']);
        expect(layoutNames(null)).toEqual([]);
    });
});

describe('the round trip', () => {
    test('save, list, read back, delete', async () => {
        expect(await loadLayouts()).toEqual({});

        await saveLayout('Dungeon', file(['dps', 'luck']));
        await saveLayout('Market', file(['coins']));

        expect(layoutNames(await loadLayouts())).toEqual(['Dungeon', 'Market']);
        expect((await getLayout('Dungeon')).config.order).toEqual(['dps', 'luck']);
        // Everything lives under the one key rather than a key per layout
        expect([...store.data.keys()]).toEqual([LAYOUTS_KEY]);

        await deleteLayout('Dungeon');
        expect(layoutNames(await loadLayouts())).toEqual(['Market']);
        expect(await getLayout('Dungeon')).toBeNull();
    });

    test('switching between two saved layouts gets each one back whole', async () => {
        await saveLayout('Dungeon', file(['dps', 'luck']));
        await saveLayout('Market', file(['coins', 'marketListings']));

        expect((await getLayout('Market')).toolasha.settings.order).toEqual(['coins', 'marketListings']);
        expect((await getLayout('Dungeon')).toolasha.settings.order).toEqual(['dps', 'luck']);
    });

    test('saving records when it happened', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        const map = await saveLayout('Dungeon', file([]));
        expect(map.Dungeon.savedAt).toBe(1_700_000_000_000);
    });

    test('storage falling over reads as no layouts rather than as an error', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        store.fail = true;

        await expect(loadLayouts()).resolves.toEqual({});
        await expect(saveLayout('Dungeon', file([]))).resolves.toEqual({});
        await expect(getLayout('Dungeon')).resolves.toBeNull();
    });

    test('a read that cannot be made keeps the map in hand rather than reading as empty', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await saveLayout('Dungeon', file(['dps']));
        await saveLayout('Market', file(['coins']));
        store.unavailable = true;
        expect(layoutNames(await loadLayouts())).toEqual(['Dungeon', 'Market']);
    });

    test('a save over a store that cannot be read is skipped, and what is stored stays', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        store.data.set(LAYOUTS_KEY, { Dungeon: { savedAt: 1, file: file(['dps']) } });
        store.unavailable = true;

        // The map reads empty (nothing was ever read), so the save is made
        // against nothing — and goes nowhere
        const map = await saveLayout('Market', file(['coins']));
        expect(layoutNames(map)).toEqual([]);
        store.unavailable = false;
        expect(layoutNames(await loadLayouts())).toEqual(['Dungeon']);
    });

    test('a save before the map was read back loses no stored layout', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        store.data.set(LAYOUTS_KEY, { Dungeon: { savedAt: 1, file: file(['dps']) } });
        store.unavailable = true;
        await loadLayouts();
        store.unavailable = false;

        const map = await saveLayout('Market', file(['coins']));
        await flushLayoutWrites();
        expect(layoutNames(map)).toEqual(['Dungeon', 'Market']);
        expect(layoutNames(store.data.get(LAYOUTS_KEY))).toEqual(['Dungeon', 'Market']);
    });

    test('after a readable load a delete sticks', async () => {
        store.data.set(LAYOUTS_KEY, {
            Dungeon: { savedAt: 1, file: file(['dps']) },
            Market: { savedAt: 2, file: file(['coins']) },
        });
        await deleteLayout('Dungeon');
        expect(layoutNames(store.data.get(LAYOUTS_KEY))).toEqual(['Market']);
    });

    test('a save and a read started together both keep the saved layout', async () => {
        store.data.set(LAYOUTS_KEY, { Dungeon: { savedAt: 1, file: file(['dps']) } });
        await loadLayouts();

        // A guard: the picker's drift check reads the map while a Save runs
        const saving = saveLayout('Market', file(['coins']));
        const reading = loadLayouts();
        const [saved, read] = await Promise.all([saving, reading]);
        await flushLayoutWrites();

        expect(layoutNames(store.data.get(LAYOUTS_KEY))).toEqual(['Dungeon', 'Market']);
        expect(layoutNames(saved)).toEqual(['Dungeon', 'Market']);
        expect(layoutNames(await loadLayouts())).toEqual(['Dungeon', 'Market']);
        expect(layoutNames(read)).toContain('Dungeon');
    });

    test('two saves in a row keep both layouts', async () => {
        const first = saveLayout('Dungeon', file(['dps']));
        const second = saveLayout('Market', file(['coins']));
        await Promise.all([first, second]);
        await flushLayoutWrites();

        expect(layoutNames(store.data.get(LAYOUTS_KEY))).toEqual(['Dungeon', 'Market']);
    });

    test('a delete with a read in flight sticks', async () => {
        store.data.set(LAYOUTS_KEY, {
            Dungeon: { savedAt: 1, file: file(['dps']) },
            Market: { savedAt: 2, file: file(['coins']) },
        });
        await loadLayouts();

        const deleting = deleteLayout('Dungeon');
        const reading = loadLayouts();
        await Promise.all([deleting, reading]);
        await flushLayoutWrites();

        expect(layoutNames(liveLayouts(store.data.get(LAYOUTS_KEY)))).toEqual(['Market']);
    });

    test('once storage is back, the next save lands', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        store.unavailable = true;
        await saveLayout('Dungeon', file(['dps']));
        expect(store.data.has(LAYOUTS_KEY)).toBe(false);

        store.unavailable = false;
        await saveLayout('Dungeon', file(['dps']));
        expect(layoutNames(store.data.get(LAYOUTS_KEY))).toEqual(['Dungeon']);
    });
});

describe('presets', () => {
    test('six are offered, each with an order and an activity; Default only resolves', () => {
        expect(presetNames()).toEqual(['Combat', 'Skilling', 'Labyrinth', 'Market', 'Dashboard', 'Dense']);
        // Retired from the switcher but still a name a stored layout or mapping can hold
        expect(isPreset('Default')).toBe(true);
        expect(PRESET_LAYOUTS.Default).toBe(PRESET_LAYOUTS.Dashboard);
        expect(
            presetFile('Default', { rows: [{ key: 'netWorth' }, { key: 'inventoryValue' }] }).toolasha.settings.visible
        ).toMatchObject({ netWorth: true, inventoryValue: false });
        expect(offeredLayouts({}).map((entry) => entry.name)).not.toContain('Default');
        // A saved layout of that name is the player's own: it still lists
        expect(offeredLayouts({ Default: { file: {} } }).map((entry) => entry.name)).toContain('Default');

        for (const name of presetNames()) {
            expect(PRESET_LAYOUTS[name].order.length).toBeGreaterThan(0);
            expect(Object.values(ACTIVITY)).toContain(PRESET_LAYOUTS[name].activity);
        }
    });

    test('a preset names each of its rows exactly once', () => {
        for (const name of presetNames()) {
            const { order } = PRESET_LAYOUTS[name];
            expect(new Set(order).size).toBe(order.length);
        }
    });

    test('Dashboard is the fourteen starting tiles, wide ones spanning both columns', () => {
        expect(PRESET_LAYOUTS.Dashboard).toEqual({
            activity: ACTIVITY.NONE,
            order: [
                'netWorth',
                'coins',
                'accountView',
                'buildScore',
                'combatLevel',
                'timeToLevel',
                'experiencePerHour',
                'dps',
                'deathsPerHour',
                'luck',
                'totalProfit',
                'consumables',
                'queueTimeLeft',
                'noticeLog',
            ],
            span: { accountView: 2, luck: 2, totalProfit: 2, consumables: 2, queueTimeLeft: 2, noticeLog: 2 },
            span3: { luck: 2, consumables: 3, noticeLog: 2 },
            sizes: {
                accountView: 'block',
                luck: 'block',
                totalProfit: 'block',
                consumables: 'wide',
                queueTimeLeft: 'block',
                noticeLog: 'wide',
            },
        });
        expect(PRESET_LAYOUTS.Dashboard.order).not.toContain('inventoryValue');
        expect(PRESET_LAYOUTS.Dashboard.order).not.toContain('skillTimeToLevel');
        expect(PRESET_LAYOUTS.Dashboard.order).not.toContain('combatSession');
        expect(PRESET_LAYOUTS.Dashboard.order).not.toContain('battleTimer');
    });

    test('the combat and labyrinth presets leave out the status and replay-check tiles', () => {
        expect(PRESET_LAYOUTS.Combat.order).not.toContain('combatStatus');
        expect(PRESET_LAYOUTS.Labyrinth.order).not.toContain('combatStatus');
        expect(PRESET_LAYOUTS.Labyrinth.order).not.toContain('replayCheck');
        expect(PRESET_LAYOUTS.Labyrinth.span.replayCheck).toBeUndefined();
        expect(PRESET_LAYOUTS.Labyrinth.order).toContain('consumables');
    });

    test('a stored mapping to Default still finds something to apply', () => {
        expect(layoutForActivity(ACTIVITY.COMBAT, { Default: ACTIVITY.COMBAT }, [])).toBe('Default');
        expect(presetFile('Default').toolasha.settings.order).toEqual(PRESET_LAYOUTS.Dashboard.order);
    });

    test('the Skilling preset is the skilling set, and no preset carries the retired tile', () => {
        expect(PRESET_LAYOUTS.Skilling.order).toEqual([
            'skillLevel',
            'timeToLevel',
            'experiencePerHour',
            'totalProfit',
            'consumables',
            'queueTimeLeft',
            'coins',
        ]);
        expect(PRESET_LAYOUTS.Skilling.span).toEqual({ consumables: 2 });
        for (const name of presetNames()) {
            expect(PRESET_LAYOUTS[name].order).not.toContain('skillTimeToLevel');
        }
    });

    test('applying Skilling switches the retired tile off and the rest of the set on', () => {
        const file = presetFile('Skilling', {
            rows: [
                { key: 'skillTimeToLevel' },
                { key: 'houses' },
                ...PRESET_LAYOUTS.Skilling.order.map((key) => ({ key })),
            ],
        });
        const visible = file.toolasha.settings.visible;
        expect(visible.skillTimeToLevel).toBe(false);
        expect(visible.houses).toBe(false);
        for (const key of PRESET_LAYOUTS.Skilling.order) expect(visible[key]).toBe(true);
    });

    test('every span is a whole number of columns a panel can actually offer', () => {
        for (const name of presetNames()) {
            const { order, span } = PRESET_LAYOUTS[name];
            for (const [key, columns] of Object.entries(span)) {
                // A span for a row the preset does not carry would never apply
                expect(order).toContain(key);
                expect(Number.isInteger(columns)).toBe(true);
                expect(columns).toBeGreaterThanOrEqual(2);
                expect(columns).toBeLessThanOrEqual(MAX_SPAN);
            }
        }
    });

    /**
     * Where a sparse row-flow grid (the panel's: no dense packing) puts each tile.
     * @param {string[]} order - Visible tiles in order
     * @param {Object} span - Stored spans
     * @param {number} columns - Grid columns
     * @returns {string[][]} Rows of keys, and the number of unfilled cells in each row
     */
    function layRows(order, span, columns) {
        const rows = [[]];
        let used = 0;
        for (const key of order) {
            const wide = spanFor(span[key], columns);
            if (used + wide > columns) {
                rows.push([]);
                used = 0;
            }
            rows[rows.length - 1].push(key);
            used += wide;
        }
        return rows.map((row) => ({
            row,
            gap: columns - row.reduce((sum, key) => sum + spanFor(span[key], columns), 0),
        }));
    }

    test('no preset leaves a hole before its last row at 1, 2 or 3 columns', () => {
        for (const name of presetNames()) {
            for (const columns of [1, 2, 3]) {
                const span = presetFile(name, { columns }).toolasha.settings.span;
                const rows = layRows(PRESET_LAYOUTS[name].order, span, columns);
                for (const { row, gap } of rows.slice(0, -1))
                    expect([name, columns, row.join('|'), gap]).toEqual([name, columns, row.join('|'), 0]);
            }
        }
    });

    test('the last row may be short, and every preset lands the rows written down', () => {
        const rowsOf = (name, columns) =>
            layRows(PRESET_LAYOUTS[name].order, presetFile(name, { columns }).toolasha.settings.span, columns).map(
                ({ row }) => row.join('|')
            );
        expect(rowsOf('Skilling', 3)).toEqual([
            'skillLevel|timeToLevel|experiencePerHour',
            'totalProfit|consumables',
            'queueTimeLeft|coins',
        ]);
        expect(rowsOf('Dashboard', 3)).toEqual([
            'netWorth|coins|accountView',
            'buildScore|combatLevel|timeToLevel',
            'experiencePerHour|dps|deathsPerHour',
            'luck|totalProfit',
            'consumables',
            'queueTimeLeft|noticeLog',
        ]);
        expect(rowsOf('Market', 3)).toEqual([
            'netWorth|coins|inventoryValue',
            'marketListings|skillBooks',
            'watchlist',
            'equipmentWatch',
        ]);
        expect(rowsOf('Combat', 3)).toEqual([
            'battleTimer|dps|deathsPerHour',
            'manaPerFight|treasure',
            'combatRevenue|luck',
            'combatSession|consumables',
        ]);
        expect(rowsOf('Labyrinth', 3)).toEqual([
            'dps|deathsPerHour|manaPerFight',
            'treasure|combatSession',
            'combatRevenue',
            'consumables',
        ]);
        expect(rowsOf('Labyrinth', 2)).toEqual([
            'dps|deathsPerHour',
            'manaPerFight',
            'treasure',
            'combatSession',
            'combatRevenue',
            'consumables',
        ]);
    });

    test('a preset built for one or two columns, or with no count given, is the flat one', () => {
        for (const name of presetNames()) {
            for (const columns of [1, 2]) {
                expect(presetFile(name, { columns }).toolasha.settings.span).toEqual(PRESET_LAYOUTS[name].span);
            }
            expect(presetFile(name).toolasha.settings.span).toEqual(PRESET_LAYOUTS[name].span);
        }
    });

    test('a preset with no size classes stays flat at any width', () => {
        expect(presetSpans('Dungeon', 9)).toBeNull();
        expect(wideSpans(['a', 'b'], undefined, 6)).toEqual({ a: 3, b: 3 });
    });

    test('a preset whose tiles do not fill the last row still has no gap inside it', () => {
        // Skilling has seven tiles; at two columns the last row is queue and coins, at three coins stretches
        const two = layRows(PRESET_LAYOUTS.Skilling.order, PRESET_LAYOUTS.Skilling.span, 2);
        expect(two[two.length - 1].row).toEqual(['queueTimeLeft', 'coins']);
        const three = layRows(PRESET_LAYOUTS.Skilling.order, PRESET_LAYOUTS.Skilling.span3, 3);
        expect(three[three.length - 1]).toEqual({ row: ['queueTimeLeft', 'coins'], gap: 0 });
    });

    const WIDE_COUNTS = [4, 5, 6, 7, 8, 9, 10, 12];

    test('from four columns up no preset has a hole in any row, and no span exceeds the grid', () => {
        for (const name of presetNames()) {
            for (const columns of WIDE_COUNTS) {
                // The panel offers at most MAX_SPAN columns; a larger count resolves as that many
                const grid = Math.min(columns, MAX_SPAN);
                const span = presetFile(name, { columns }).toolasha.settings.span;
                for (const [key, wide] of Object.entries(span)) {
                    expect(PRESET_LAYOUTS[name].order).toContain(key);
                    expect(Number.isInteger(wide)).toBe(true);
                    expect(wide).toBeGreaterThanOrEqual(2);
                    expect(wide).toBeLessThanOrEqual(grid);
                }
                const rows = layRows(PRESET_LAYOUTS[name].order, span, grid);
                for (const { row, gap } of rows)
                    expect([name, columns, row.join('|'), gap]).toEqual([name, columns, row.join('|'), 0]);
            }
        }
    });

    test('the wide spans are a function of the column count alone and are not shared between calls', () => {
        const first = presetSpans('Combat', 9);
        first.treasure = 99;
        expect(presetSpans('Combat', 9).treasure).not.toBe(99);
        expect(presetSpans('Combat', 9)).toEqual(presetSpans('Combat', 9));
        expect(PRESET_LAYOUTS.Combat.sizes.treasure).toBe('block');
        expect(presetSpans('Combat', 12)).toEqual(presetSpans('Combat', MAX_SPAN));
    });

    test('blocks and lists get more of a wide grid than figures do', () => {
        const nine = presetSpans('Combat', 9);
        expect(nine.consumables).toBeGreaterThanOrEqual(5);
        expect(nine.treasure).toBeGreaterThanOrEqual(3);
        expect(nine.dps).toBe(2);
        const six = presetSpans('Market', 6);
        expect(six.equipmentWatch).toBe(6);
    });

    test('every preset lands the rows written down at six and nine columns', () => {
        const rowsOf = (name, columns) =>
            layRows(PRESET_LAYOUTS[name].order, presetSpans(name, columns), columns).map(({ row }) => row.join('|'));
        expect(rowsOf('Combat', 6)).toEqual([
            'battleTimer|dps|deathsPerHour|manaPerFight|treasure',
            'combatRevenue|luck|combatSession',
            'consumables',
        ]);
        expect(rowsOf('Combat', 9)).toEqual([
            'battleTimer|dps|deathsPerHour|manaPerFight',
            'treasure|combatRevenue|luck',
            'combatSession|consumables',
        ]);
        expect(rowsOf('Skilling', 6)).toEqual([
            'skillLevel|timeToLevel|experiencePerHour|totalProfit',
            'consumables|queueTimeLeft|coins',
        ]);
        expect(rowsOf('Skilling', 9)).toEqual([
            'skillLevel|timeToLevel|experiencePerHour|totalProfit',
            'consumables|queueTimeLeft|coins',
        ]);
        expect(rowsOf('Labyrinth', 6)).toEqual([
            'dps|deathsPerHour|manaPerFight|treasure|combatSession',
            'combatRevenue|consumables',
        ]);
        expect(rowsOf('Labyrinth', 9)).toEqual([
            'dps|deathsPerHour|manaPerFight|treasure',
            'combatSession|combatRevenue|consumables',
        ]);
        expect(rowsOf('Market', 6)).toEqual([
            'netWorth|coins|inventoryValue|marketListings|skillBooks|watchlist',
            'equipmentWatch',
        ]);
        expect(rowsOf('Market', 9)).toEqual([
            'netWorth|coins|inventoryValue|marketListings',
            'skillBooks|watchlist|equipmentWatch',
        ]);
        expect(rowsOf('Dashboard', 6)).toEqual([
            'netWorth|coins|accountView|buildScore|combatLevel',
            'timeToLevel|experiencePerHour|dps|deathsPerHour|luck',
            'totalProfit|consumables',
            'queueTimeLeft|noticeLog',
        ]);
        expect(rowsOf('Dashboard', 9)).toEqual([
            'netWorth|coins|accountView|buildScore',
            'combatLevel|timeToLevel|experiencePerHour|dps',
            'deathsPerHour|luck|totalProfit',
            'consumables|queueTimeLeft',
            'noticeLog',
        ]);
    });

    test('Dense is the twenty tiles of the maintainer overlay, in order, never chosen by activity', () => {
        expect(presetNames().indexOf('Dense')).toBe(presetNames().indexOf('Dashboard') + 1);
        expect(PRESET_LAYOUTS.Dense.activity).toBe(ACTIVITY.NONE);
        expect(PRESET_LAYOUTS.Dense.order).toHaveLength(20);
        expect(PRESET_LAYOUTS.Dense.order.slice(0, 5)).toEqual([
            'battleTimer',
            'experiencePerHour',
            'deathsPerHour',
            'combatStatus',
            'combatRevenue',
        ]);
        expect(PRESET_LAYOUTS.Dense.order[19]).toBe('netWorth');
        expect(PRESET_LAYOUTS.Dense.order).not.toContain('overExpected');
        expect(layoutForActivity(ACTIVITY.COMBAT, {}, [])).toBe('Combat');
        const nine = presetSpans('Dense', 9);
        expect(nine).toMatchObject({
            battleTimer: 3,
            experiencePerHour: 2,
            combatRevenue: 3,
            totalProfit: 5,
            consumables: 4,
            equipmentWatch: 5,
            dps: 3,
            luck: 2,
            netWorth: 2,
        });
        // The single width that differs from the live overlay, so the row closes
        expect(nine.treasure).toBe(3);
    });

    test('Dense reads in full rows at three and nine columns', () => {
        const rowsOf = (columns) =>
            layRows(PRESET_LAYOUTS.Dense.order, presetSpans('Dense', columns), columns).map(({ row }) => row.join('|'));
        expect(rowsOf(3)).toEqual([
            'battleTimer',
            'experiencePerHour|deathsPerHour|combatStatus',
            'combatRevenue',
            'timeToLevel|houses|totalProfit',
            'consumables|equipmentWatch',
            'coins|marketListings|dps',
            'luck|watchlist|skillBooks',
            'inventoryValue|treasure',
            'buildScore|netWorth',
        ]);
        expect(rowsOf(9)).toEqual([
            'battleTimer|experiencePerHour|deathsPerHour|combatStatus',
            'combatRevenue|timeToLevel|houses',
            'totalProfit|consumables',
            'equipmentWatch|coins|marketListings',
            'dps|luck|watchlist|skillBooks',
            'inventoryValue|treasure|buildScore|netWorth',
        ]);
        expect(rowsOf(2)).toEqual([
            'battleTimer',
            'experiencePerHour|deathsPerHour',
            'combatStatus',
            'combatRevenue',
            'timeToLevel',
            'houses',
            'totalProfit',
            'consumables',
            'equipmentWatch',
            'coins|marketListings',
            'dps',
            'luck|watchlist',
            'skillBooks|inventoryValue',
            'treasure',
            'buildScore|netWorth',
        ]);
    });

    test('Dense is drawn at the 80% text size of the overlay it was copied from; the others at full size', () => {
        for (const name of presetNames())
            expect([name, presetFile(name).toolasha.settings.textScale]).toEqual([name, name === 'Dense' ? 80 : 100]);
    });

    test('Dense on one column is one tile per row in order', () => {
        const span = presetFile('Dense', { columns: 1 }).toolasha.settings.span;
        expect(PRESET_LAYOUTS.Dense.order.map((key) => spanFor(span[key], 1))).toEqual(Array(20).fill(1));
    });

    test('the Default alias and a saved layout named Dense keep their meanings', async () => {
        expect(PRESET_LAYOUTS.Default).toBe(PRESET_LAYOUTS.Dashboard);
        expect(offeredLayouts({ Dense: { file: {} } }).map((entry) => entry.name)).not.toContain('Dense · preset');
        expect(offeredLayouts({ Dense: { file: {} } }).filter((entry) => entry.name === 'Dense')).toHaveLength(1);
        const mine = file(['dps']);
        await saveLayout('Dense', mine);
        expect(await getLayout('Dense')).toEqual(mine);
    });

    test('a wide preset file is the same shape older builds read: an order and a flat numeric span map', () => {
        const built = presetFile('Dense', { columns: 9 }).toolasha.settings;
        expect(built.version).toBe(2);
        expect(built.columns).toBe(2);
        for (const wide of Object.values(built.span)) expect(Number.isInteger(wide)).toBe(true);
        expect(built.sizes).toBeUndefined();
        expect(JSON.parse(JSON.stringify(built)).span).toEqual(built.span);
    });

    test('every span3 entry names a tile of the preset and asks for at most three columns', () => {
        for (const name of presetNames()) {
            for (const [key, columns] of Object.entries(PRESET_LAYOUTS[name].span3 || {})) {
                expect(PRESET_LAYOUTS[name].order).toContain(key);
                expect(columns).toBeGreaterThanOrEqual(2);
                expect(columns).toBeLessThanOrEqual(3);
            }
        }
    });

    test('a preset reads the same at every width, which is the point', () => {
        // On one column a span of two clamps to one and the order is unchanged,
        // so there is no narrow-mode branch anywhere
        for (const name of presetNames()) {
            const { order, span } = PRESET_LAYOUTS[name];
            for (const columns of [1, 2, 3, MAX_SPAN]) {
                const drawn = order.map((key) => spanFor(span[key], columns));
                expect(drawn.every((wide) => wide >= 1 && wide <= columns)).toBe(true);
            }
        }
    });

    test('activity presets claim different activities, with dashboard choices mapped to none', () => {
        const activities = presetNames().map((name) => PRESET_LAYOUTS[name].activity);
        const active = activities.filter((activity) => activity !== ACTIVITY.NONE);
        expect(new Set(active).size).toBe(active.length);
        // The Dashboard and Dense are the two a character picks by hand
        expect(activities.filter((activity) => activity === ACTIVITY.NONE)).toHaveLength(2);
    });

    test('a preset is a layout file of exactly the shape a saved one has', () => {
        const built = presetFile('Combat').toolasha.settings;

        expect(built.version).toBe(2);
        expect(built.order).toEqual(PRESET_LAYOUTS.Combat.order);
        expect(built.span).toEqual(PRESET_LAYOUTS.Combat.span);
        expect(built.locked).toBe(true);
        // Nothing measured, nothing placed: a preset is no longer a function of
        // how wide the panel it is about to land on happens to be
        expect(built.positions).toBeUndefined();
        expect(built.sizes).toBeUndefined();
    });

    test('a preset switches its own rows on, and every other registered row off', () => {
        const rows = [...PRESET_LAYOUTS.Market.order, 'dps', 'luck'].map((key) => ({ key }));
        const visible = presetFile('Market', { rows }).toolasha.settings.visible;

        for (const key of PRESET_LAYOUTS.Market.order) expect(visible[key]).toBe(true);
        // Said out loud, row by row — an unmentioned row falls back to its own
        // default, which is on for nearly every row in the script
        expect(visible.dps).toBe(false);
        expect(visible.luck).toBe(false);
    });

    test('with nothing registered it switches nothing off, rather than everything', () => {
        // Built before the features have loaded, "no rows exist" must not be
        // read as "every row is off"
        const visible = presetFile('Market', { rows: [] }).toolasha.settings.visible;

        for (const key of PRESET_LAYOUTS.Market.order) expect(visible[key]).toBe(true);
        expect(visible.dps).toBeUndefined();
    });

    test('a row no feature has registered keeps its place in the order', () => {
        const built = presetFile('Market', { rows: [{ key: 'netWorth' }] }).toolasha.settings;

        // Still on and still in the order, so it appears if its feature returns
        expect(built.visible.watchlist).toBe(true);
        expect(built.order).toEqual(PRESET_LAYOUTS.Market.order);
    });

    test('names are recognised, and anything else is not', () => {
        expect(isPreset('Combat')).toBe(true);
        expect(isPreset('  Combat  ')).toBe(true);
        expect(isPreset('Dungeon')).toBe(false);
        expect(presetFile('Dungeon')).toBeNull();
    });

    test('a preset can be applied without ever having been saved', async () => {
        await expect(getLayout('Skilling')).resolves.not.toBeNull();
        expect(await loadLayouts()).toEqual({});
    });

    test('presets cannot be deleted — deleting one leaves it exactly where it was', async () => {
        await deleteLayout('Combat');

        expect(isPreset('Combat')).toBe(true);
        expect(await getLayout('Combat')).not.toBeNull();
    });

    test('saving under a preset name shadows it rather than failing', async () => {
        await saveLayout('Combat', file(['coins']));

        // The name now resolves to the copy
        expect((await getLayout('Combat')).toolasha.settings.order).toEqual(['coins']);
        // And the dropdown offers it once, as a saved layout
        const offered = offeredLayouts(await loadLayouts());
        expect(offered.filter((entry) => entry.name === 'Combat')).toEqual([
            { name: 'Combat', preset: false, label: 'Combat' },
        ]);
    });

    test('the dropdown lists what is saved first, then the presets, marked', () => {
        const offered = offeredLayouts({ Dungeon: { file: file([]) } });

        expect(offered[0]).toEqual({ name: 'Dungeon', preset: false, label: 'Dungeon' });
        expect(offered[1]).toEqual({ name: 'Combat', preset: true, label: `Combat${PRESET_SUFFIX}` });
        expect(offered).toHaveLength(1 + presetNames().length);
    });
});

describe('the columns a preset was designed for', () => {
    test('Dense was drawn for nine, by its exact map', () => {
        expect(presetDesignedColumns('Dense')).toBe(9);
        expect(presetDesignedColumns('  Dense ')).toBe(9);
    });

    test('the activity presets and the dashboard carry no such count, so a narrow panel treats them as before', () => {
        for (const name of ['Combat', 'Skilling', 'Labyrinth', 'Market', 'Dashboard', 'Default'])
            expect(presetDesignedColumns(name)).toBe(0);
    });

    test('a name that is no preset is 0', () => {
        expect(presetDesignedColumns('My own layout')).toBe(0);
        expect(presetDesignedColumns(null)).toBe(0);
    });
});

describe('which layout an activity wants', () => {
    test('the preset for it, when nothing has been said', () => {
        expect(layoutForActivity(ACTIVITY.COMBAT, {}, [])).toBe('Combat');
        expect(layoutForActivity(ACTIVITY.LABYRINTH, {}, [])).toBe('Labyrinth');
    });

    test('a layout the player mapped to it beats the preset', () => {
        expect(layoutForActivity(ACTIVITY.COMBAT, { Dungeon: ACTIVITY.COMBAT }, ['Dungeon'])).toBe('Dungeon');
    });

    test('a mapping naming a layout that no longer exists is ignored', () => {
        expect(layoutForActivity(ACTIVITY.COMBAT, { Gone: ACTIVITY.COMBAT }, [])).toBe('Combat');
    });

    test('nothing is wanted for no activity', () => {
        expect(layoutForActivity(null, {}, [])).toBeNull();
        expect(layoutForActivity(ACTIVITY.NONE, { Dungeon: ACTIVITY.NONE }, ['Dungeon'])).toBeNull();
    });
});

describe('deciding whether to switch', () => {
    const at = 1_700_000_000_000;

    /**
     * Run the decision with everything defaulted to "yes, switch".
     * @param {Object} input - Overrides
     * @returns {Object} What `decideAutoSwitch` returned
     */
    function decide(input) {
        return decideAutoSwitch({ enabled: true, locked: true, mappings: {}, saved: [], ...input });
    }

    test('an activity that has just appeared is not acted on yet', () => {
        const first = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at });
        expect(first.apply).toBeNull();

        const tooSoon = decide({ state: first.state, activity: ACTIVITY.COMBAT, now: at + 9_000 });
        expect(tooSoon.apply).toBeNull();
    });

    test('an activity that holds long enough brings up its layout', () => {
        const first = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at });
        const settled = decide({ state: first.state, activity: ACTIVITY.COMBAT, now: at + SWITCH_STABILITY_MS });

        expect(settled.apply).toBe('Combat');
    });

    test('it only switches once — the same activity does not reapply every second', () => {
        let state = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at }).state;
        const applied = decide({ state, activity: ACTIVITY.COMBAT, now: at + SWITCH_STABILITY_MS });
        state = applied.state;

        expect(applied.apply).toBe('Combat');
        expect(decide({ state, activity: ACTIVITY.COMBAT, now: at + 60_000 }).apply).toBeNull();
    });

    test('a brief flick to something else does not switch, and does not restart the wait for the real one', () => {
        let state = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at }).state;
        state = decide({ state, activity: ACTIVITY.COMBAT, now: at + SWITCH_STABILITY_MS }).state;

        // A second of nothing between two combat batches
        const blip = decide({ state, activity: ACTIVITY.SKILLING, now: at + 20_000 });
        expect(blip.apply).toBeNull();

        const back = decide({ state: blip.state, activity: ACTIVITY.SKILLING, now: at + 25_000 });
        expect(back.apply).toBeNull();
    });

    test('a change that holds does switch', () => {
        let state = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at }).state;
        state = decide({ state, activity: ACTIVITY.COMBAT, now: at + SWITCH_STABILITY_MS }).state;

        state = decide({ state, activity: ACTIVITY.SKILLING, now: at + 20_000 }).state;
        const settled = decide({ state, activity: ACTIVITY.SKILLING, now: at + 20_000 + SWITCH_STABILITY_MS });

        expect(settled.apply).toBe('Skilling');
    });

    test('switched off, nothing happens however long anything holds', () => {
        let state = freshSwitchState();
        state = decide({ state, activity: ACTIVITY.COMBAT, now: at, enabled: false }).state;

        expect(decide({ state, activity: ACTIVITY.COMBAT, now: at + 60_000, enabled: false }).apply).toBeNull();
    });

    test('an unlocked layout is never switched out from under whoever is arranging it', () => {
        let state = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at, locked: false }).state;
        const held = decide({ state, activity: ACTIVITY.COMBAT, now: at + 60_000, locked: false });

        expect(held.apply).toBeNull();

        // And the wait is not restarted by the lock going back on: the timer is
        // about the world, not about permission
        state = held.state;
        expect(decide({ state, activity: ACTIVITY.COMBAT, now: at + 61_000 }).apply).toBe('Combat');
    });

    test('an unknown activity switches nothing', () => {
        const state = decide({ state: freshSwitchState(), activity: null, now: at }).state;
        expect(decide({ state, activity: null, now: at + 60_000 }).apply).toBeNull();
    });

    test('picking a layout by hand holds off the next switch', () => {
        let state = decide({ state: freshSwitchState(), activity: ACTIVITY.COMBAT, now: at }).state;
        state = pauseForManualChoice(state, ACTIVITY.COMBAT);

        expect(decide({ state, activity: ACTIVITY.COMBAT, now: at + 60_000 }).apply).toBeNull();
    });

    test('the hold lifts at the next change of activity, not on a timer', () => {
        let state = pauseForManualChoice(freshSwitchState(), ACTIVITY.COMBAT);

        state = decide({ state, activity: ACTIVITY.SKILLING, now: at }).state;
        expect(state.paused).toBe(false);

        const settled = decide({ state, activity: ACTIVITY.SKILLING, now: at + SWITCH_STABILITY_MS });
        expect(settled.apply).toBe('Skilling');
    });

    test('a hand-picked layout during an unrecognised activity still holds off', () => {
        let state = pauseForManualChoice(freshSwitchState(), null);

        state = decide({ state, activity: null, now: at }).state;
        expect(state.paused).toBe(true);

        state = decide({ state, activity: ACTIVITY.COMBAT, now: at + 1000 }).state;
        expect(state.paused).toBe(false);
    });

    test('a mapped layout of the player’s own is what gets applied', () => {
        const state = decide({
            state: freshSwitchState(),
            activity: ACTIVITY.COMBAT,
            now: at,
            mappings: { Dungeon: ACTIVITY.COMBAT },
            saved: ['Dungeon'],
        }).state;

        const settled = decide({
            state,
            activity: ACTIVITY.COMBAT,
            now: at + SWITCH_STABILITY_MS,
            mappings: { Dungeon: ACTIVITY.COMBAT },
            saved: ['Dungeon'],
        });
        expect(settled.apply).toBe('Dungeon');
    });
});

describe('merging two devices saved layouts', () => {
    const layout = (savedAt, tag) => ({ savedAt, file: { tag } });

    test('the union keeps a layout only one device has', () => {
        const merged = mergeLayoutMaps({ Combat: layout(1000, 'a') }, { Market: layout(2000, 'b') });

        expect(Object.keys(merged).sort()).toEqual(['Combat', 'Market']);
    });

    test('the same name resolves to the later save, in either direction', () => {
        const old = { Combat: layout(1000, 'old') };
        const fresh = { Combat: layout(9000, 'new') };

        expect(mergeLayoutMaps(old, fresh).Combat.file.tag).toBe('new');
        expect(mergeLayoutMaps(fresh, old).Combat.file.tag).toBe('new');
    });

    test('a stamped layout beats a stamp-less legacy one, whichever side holds it', () => {
        const stamped = { Combat: layout(1000, 'stamped') };
        const legacy = { Combat: { file: { tag: 'legacy' } } };

        expect(mergeLayoutMaps(stamped, legacy).Combat.file.tag).toBe('stamped');
        expect(mergeLayoutMaps(legacy, stamped).Combat.file.tag).toBe('stamped');
    });

    test('two stamp-less layouts fall back to last-write-wins', () => {
        const local = { Combat: { file: { tag: 'mine' } } };
        const incoming = { Combat: { file: { tag: 'theirs' } } };

        expect(mergeLayoutMaps(local, incoming).Combat.file.tag).toBe('theirs');
    });

    test('an absent side merges to the side that exists', () => {
        expect(mergeLayoutMaps(null, { Combat: layout(1, 'a') }).Combat.file.tag).toBe('a');
        expect(mergeLayoutMaps({ Combat: layout(1, 'a') }, null).Combat.file.tag).toBe('a');
        expect(mergeLayoutMaps(null, null)).toEqual({});
    });

    test('absence alone is not a deletion: a layout with no tombstone on either side is kept', () => {
        // Without a tombstone the union cannot tell "deleted here" from "never
        // seen there", and keeping the layout is the cheaper mistake of the two
        const deleted = {};
        const stillHas = { Combat: layout(1000, 'a') };

        expect(Object.keys(mergeLayoutMaps(deleted, stillHas))).toEqual(['Combat']);
        expect(Object.keys(mergeLayoutMaps(stillHas, deleted))).toEqual(['Combat']);
    });
});

describe('a deleted layout and a sync fold with an earlier copy of the map', () => {
    // With one device, every automatic push folds this device's map with the gist's, which is this device's
    // own earlier upload: before tombstones the union put a deleted layout back, and the next pull wrote it here
    const stored = () => JSON.parse(JSON.stringify(store.data.get(LAYOUTS_KEY)));
    const fold = () => mergeForKey('settings', LAYOUTS_KEY);
    const names = (map) => layoutNames(map);
    let clock;

    beforeEach(() => {
        clock = 1_700_000_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1000));
    });

    /** Three layouts, the middle one deleted: the copies before and after */
    async function threeLessOne() {
        await saveLayout('Alpha', file(['dps']));
        await saveLayout('Beta', file(['luck']));
        await saveLayout('Gamma', file(['coins']));
        const before = stored();
        await deleteLayout('Beta');
        return { before, after: stored() };
    }

    test('a deleted layout stays deleted, and the fold hands back this device’s map', async () => {
        const { before, after } = await threeLessOne();
        const { merge, foldPull } = fold();

        expect(merge(after, before)).toEqual(after);
        expect(foldPull(after, merge(after, before))).toEqual(after);
        expect(names(merge(before, after))).toEqual(['Alpha', 'Gamma']);
        // Readers never see the tombstone
        expect(Object.keys(await loadLayouts())).toEqual(['Alpha', 'Gamma']);
        expect(await getLayout('Beta')).toBeNull();
    });

    test('an older build’s copy, with no tombstone, does not bring it back, stamped or not', async () => {
        const { before, after } = await threeLessOne();
        const stampless = { ...before, Beta: { file: before.Beta.file } };

        for (const older of [before, stampless]) {
            expect(names(fold().merge(after, older))).toEqual(['Alpha', 'Gamma']);
            expect(names(fold().merge(older, after))).toEqual(['Alpha', 'Gamma']);
        }
    });

    test('a layout saved again under the name after the delete is kept', async () => {
        const { before, after } = await threeLessOne();
        await saveLayout('Beta', file(['luck', 'xp']));
        const now = stored();

        for (const earlier of [before, after]) {
            expect(fold().merge(now, earlier)).toEqual(now);
            expect(fold().merge(earlier, now).Beta.file.config.order).toEqual(['luck', 'xp']);
        }
    });

    test('a delete in the same millisecond as the save still sticks, and a save in the same one as the delete', async () => {
        Date.now.mockImplementation(() => clock);
        await saveLayout('Beta', file(['luck']));
        const saved = stored();
        await deleteLayout('Beta');
        const deleted = stored();
        expect(names(fold().merge(saved, deleted))).toEqual([]);

        await saveLayout('Beta', file(['xp']));
        expect(names(fold().merge(deleted, stored()))).toEqual(['Beta']);
    });

    test('deleting a name that is not saved, or a preset, writes no tombstone', async () => {
        await saveLayout('Alpha', file(['dps']));
        await deleteLayout('Nowhere');
        await deleteLayout('Combat');
        expect(Object.keys(stored())).toEqual(['Alpha']);
    });

    test('tombstones are bounded, and a stamp that is not a time removes nothing', () => {
        const many = {};
        for (let index = 0; index < 250; index++) many[`gone ${index}`] = { removedAt: 1_700_000_000_000 + index };
        const merged = mergeLayoutMaps(many, many);
        expect(Object.keys(merged)).toHaveLength(200);
        expect(merged['gone 249']).toBeDefined();
        expect(merged['gone 0']).toBeUndefined();

        const kept = { Alpha: { savedAt: 5, file: file(['dps']) } };
        for (const removedAt of [0, -1, 'soon', null, true]) {
            expect(names(mergeLayoutMaps(kept, { Alpha: { removedAt } }))).toEqual(['Alpha']);
        }
    });
});

describe('a device whose clock runs ahead (#1227)', () => {
    const T = Date.parse('2026-12-03T12:00:00.000Z');
    const HOUR = 60 * 60 * 1000;

    afterEach(async () => {
        const { resetServerClock } = await import('../../core/server-clock.js');
        resetServerClock();
        vi.useRealTimers();
    });

    test('a layout deleted on it is stamped on the server clock, so a later save elsewhere wins', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T);
        await saveLayout('Beta', file(['luck']));
        vi.setSystemTime(T + 2 * HOUR);
        resetServerClock();
        learnServerClock(T + 1000, Date.now());

        await deleteLayout('Beta');

        const removedAt = JSON.parse(JSON.stringify(store.data.get(LAYOUTS_KEY))).Beta.removedAt;
        expect(removedAt).toBeLessThan(T + 60 * 1000);
    });
});
