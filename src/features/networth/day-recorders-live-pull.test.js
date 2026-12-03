/**
 * A sync pull lands under a running page for the three per-day recorders that were still latching their keys
 * (combat loot, chest openings, production income). The store re-reads what the pull wrote and tells the
 * recorder through `onRefreshed`; the recorder folds the pulled days under the rows it holds, so the next save
 * writes both what this device recorded and what the other device did.
 *
 * Worst failure pinned here: a pulled day dropped by the next save, or this device's unsaved day dropped by the
 * fold. A repeated panel read is the mild one.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import combatLoot from './combat-loot-recorder.js';
import chestOpenings from './chest-opening-recorder.js';
import productionIncome from './production-income-recorder.js';
import { foldPulledDays } from './day-row-retention.js';

const hoisted = vi.hoisted(() => ({
    /** createChunkedHistory options and the refresh listener, by label */
    stores: new Map(),
    saved: new Map(),
    loaded: new Map(),
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {}, offSettingChange: () => {} },
}));
vi.mock('../../core/storage.js', () => ({ default: { isQuotaExceeded: () => false } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {}, onSocketEvent: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getCurrentCharacterId: () => 'me',
        isFromActiveSocket: () => true,
        getCurrentActions: () => [],
        characterData: null,
    },
}));
vi.mock('../../utils/chunked-history.js', async (importOriginal) => ({
    ...(await importOriginal()),
    createChunkedHistory: (options) => {
        const entry = { options, listener: null };
        hoisted.stores.set(options.label, entry);
        return {
            load: async () => structuredClone(hoisted.loaded.get(options.label) ?? []),
            save: (_charId, rows) => hoisted.saved.set(options.label, structuredClone(rows)),
            forget: () => {},
            onRefreshed: (listener) => {
                entry.listener = listener;
            },
        };
    },
}));

const stretch = (from, to) => ({ first: { t: from, loot: { a: 1 } }, last: { t: to, loot: { a: 2 } } });

const FAMILIES = [
    {
        label: 'CombatLoot',
        recorder: combatLoot,
        prefix: 'combatLootRec',
        mine: { d: '2026-12-02', runs: { r1: { stretches: [stretch(100, 200)] } } },
        theirsSameDay: { d: '2026-12-02', runs: { r1: { stretches: [stretch(100, 200), stretch(900, 950)] } } },
        theirsOtherDay: { d: '2026-12-01', runs: { r2: { stretches: [stretch(10, 20)] } } },
        extended: (row) => row.runs.r1.stretches.length,
    },
    {
        label: 'ChestOpenings',
        recorder: chestOpenings,
        prefix: 'chestOpenRec',
        mine: { d: '2026-12-02', openings: { '/items/small_treasure_chest': { count: 3, gained: {} } } },
        theirsSameDay: {
            d: '2026-12-02',
            openings: {
                '/items/small_treasure_chest': { count: 3, gained: {} },
                '/items/medium_treasure_chest': { count: 2, gained: {} },
            },
        },
        theirsOtherDay: { d: '2026-12-01', openings: { '/items/large_treasure_chest': { count: 1, gained: {} } } },
        extended: (row) => Object.keys(row.openings).length,
    },
    {
        label: 'ProductionIncome',
        recorder: productionIncome,
        prefix: 'prodIncomeRec',
        mine: { d: '2026-12-02', outputValue: 100, inputValue: 40, actions: 5, offlineProfit: 0 },
        theirsSameDay: { d: '2026-12-02', outputValue: 300, inputValue: 120, actions: 15, offlineProfit: 0 },
        theirsOtherDay: { d: '2026-12-01', outputValue: 50, inputValue: 20, actions: 2, offlineProfit: 0 },
        extended: (row) => row.actions,
    },
];

describe.each(FAMILIES)('$label recorder takes a pull under the running page', (family) => {
    const { recorder, label } = family;

    beforeEach(async () => {
        hoisted.loaded.set(label, [structuredClone(family.mine)]);
        hoisted.saved.delete(label);
        recorder.cleanup();
        recorder._rows = [];
        recorder._charId = null;
        recorder._loading = null;
        await recorder.initialize();
        await recorder.load();
    });

    afterEach(() => {
        recorder.cleanup();
        hoisted.loaded.clear();
    });

    test('the store is asked to be live-safe (the registry side is pinned in sync-merge-registry.coverage)', () => {
        expect(hoisted.stores.get(label).options.liveSafe).toBe(true);
    });

    test('a pulled day and a longer copy of a held day are both kept, and the next save writes both', () => {
        const { listener } = hoisted.stores.get(label);
        expect(typeof listener).toBe('function');

        // This device holds a day it has not saved yet
        recorder._rows.unshift({ ...structuredClone(family.theirsOtherDay), d: '2026-11-30' });

        // The store announces what the pull wrote
        listener('me', [structuredClone(family.theirsOtherDay), structuredClone(family.theirsSameDay)], []);
        recorder._save();

        const written = hoisted.saved.get(label);
        expect(written.map((row) => row.d)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);
        const today = written.find((row) => row.d === '2026-12-02');
        expect(family.extended(today)).toBeGreaterThan(family.extended(family.mine));
    });

    test('a day only this device holds survives a pull that does not carry it', () => {
        const { listener } = hoisted.stores.get(label);
        listener('me', [structuredClone(family.theirsOtherDay)], []);
        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-12-01', '2026-12-02']);
    });

    test('a tombstone the pull brought removes only the days it names', () => {
        const { listener } = hoisted.stores.get(label);
        listener('me', [structuredClone(family.theirsOtherDay)], []);
        listener('me', [], [{ d: '2026-12-01' }]);
        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-12-02']);
    });

    test('a pull for another character, or during a load, changes nothing', () => {
        const { listener } = hoisted.stores.get(label);
        listener('someone-else', [structuredClone(family.theirsOtherDay)], []);
        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-12-02']);
        recorder._loading = Promise.resolve();
        listener('me', [structuredClone(family.theirsOtherDay)], []);
        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-12-02']);
    });
});

describe('foldPulledDays', () => {
    const merge = (a, b) => ({ ...a, ...b });

    test('answers null when the pull changes nothing, and never mutates the rows it was given', () => {
        const rows = [{ d: '2026-12-02', n: 1 }];
        expect(foldPulledDays(rows, [{ d: '2026-12-02', n: 1 }], [], merge)).toBeNull();
        const next = foldPulledDays(rows, [{ d: '2026-12-01', n: 2 }], [], merge);
        expect(next.map((row) => row.d)).toEqual(['2026-12-01', '2026-12-02']);
        expect(rows).toHaveLength(1);
    });

    test('ignores rows with no day and an empty input', () => {
        expect(foldPulledDays([], [{ n: 1 }, null], undefined, merge)).toBeNull();
        expect(foldPulledDays([], [], [], merge)).toBeNull();
    });
});
