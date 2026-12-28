/**
 * The Combat Sim and Lab Sim panels' remembered choices and results take a sync pull without a reload.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, vi, beforeEach } from 'vitest';

let db = new Map();

vi.mock('../../core/storage.js', () => ({
    default: {
        listStores: () => Promise.resolve(Array.from(db.keys())),
        getAll: (storeName) => Promise.resolve(Object.fromEntries(db.get(storeName) || new Map())),
        getAllChecked: async (...args) => ({
            ok: true,
            rows: await ((storeName) => Promise.resolve(Object.fromEntries(db.get(storeName) || new Map())))(...args),
        }),
        beginRestore: vi.fn(() => Promise.resolve()),
        finishRestore: vi.fn(),
        endRestore: () => Promise.resolve(),
        putAll: (storeName, entries) => {
            const store = db.get(storeName) || new Map();
            for (const [key, value] of Object.entries(entries || {})) store.set(key, value);
            db.set(storeName, store);
            return Promise.resolve(Object.keys(entries || {}).length);
        },
        get: (key, storeName, fallback) => {
            const store = db.get(storeName);
            return Promise.resolve(store?.has(key) ? store.get(key) : fallback);
        },
        getMany: (keys, storeName) => {
            const store = db.get(storeName);
            return Promise.resolve(new Map(keys.map((key) => [key, store?.has(key) ? store.get(key) : null])));
        },
    },
}));

vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_123`,
    readScoped: async () => null,
    writeScoped: async () => true,
}));

const {
    incomingWins,
    laterSavedAtWins,
    mergeFieldRecord,
    mergeBudgetBaskets,
    stampBasketB,
    BASKET_B_STAMPS,
    StoredValueMemo,
    pulledNames,
} = await import('./sim-sync-keys.js');
const { mergeLabComparison, LabComparisonStore } = await import('./lab-sim-comparison.js');
await import('./trigger-result-cache.js');
await import('./lab-skilling-loadouts.js');
await import('./party-roster.js');
const { mergeZoneSimRates, mergeAllZonesSnapshot, mergeSimConsumableRates, mergeSimConsumableRatesByZone } =
    await import('../../utils/all-zones-snapshot.js');
const { scriptVersion } = await import('../../utils/script-version.js');
const { isLiveSafeKey } = await import('../../utils/sync-merge-registry.js');
const { exportEverything, importEverything } = await import('../../utils/full-backup.js');
const storageMock = (await import('../../core/storage.js')).default;

/** Every simulator key a pull may write, by store */
const KEYS = [
    // Lab Sim, per character
    ['settings', 'labSimUpgradeDimensions'],
    ['settings', 'labSimUpgradeScope'],
    ['settings', 'labSimUpgradeLevelSource'],
    ['settings', 'labSimSwapAuraOnly'],
    ['settings', 'labSimShrineCapToGuild'],
    ['settings', 'labSimUpgradeRoomLevels'],
    ['settings', 'labSimUpgradeTargetFloor'],
    ['settings', 'labSimUpgradeInputs'],
    ['settings', 'labSimUpgradeMode'],
    ['settings', 'labSimSkillingRoomLevels'],
    ['settings', 'labSimSkillingTargetClear'],
    ['settings', 'labSimSkillingTargetFloor'],
    ['settings', 'labSimSkillingInputs'],
    ['settings', 'labSimTokenBuffLevels'],
    ['settings', 'labSimCheckedSwaps'],
    ['settings', 'labSimTriggerChoices'],
    ['settings', 'labSimSkillingLoadouts'],
    ['settings', 'labSimComparisonRuns'],
    ['settings', 'labSimComparisonBaseline'],
    ['combatExport', 'labSimUpgradeResults-fullkit'],
    // Lab Sim, global: the Cards | Table pick
    ['settings', 'labSimResultsView'],
    // Combat Sim
    ['settings', 'combatSimUpgradeModes'],
    ['settings', 'combatSimTriggerChoices'],
    ['settings', 'combatSimSwapAuraOnly'],
    ['settings', 'combatSimShrineCapToGuild'],
    ['settings', 'combatSimBudgetConstraints'],
    ['settings', 'combatSimBudgetBaskets'],
    ['settings', 'combatSimHouseNonCombatBundle'],
    ['settings', 'combatSimResimCloseCalls'],
    ['settings', 'combatSimUpgradeInputs'],
    ['settings', 'combatSimLastZone'],
    ['settings', 'combatSimUpgradeColumns'],
    ['settings', 'combatSimResultsCollapsed'],
    ['settings', 'combatSimTriggerLastResult'],
    ['settings', 'combatSimAllZonesMaxTierFood'],
    ['settings', 'combatSimAllZonesScoreScale'],
    ['settings', 'combatSimAllZonesIncludeDungeons'],
    ['settings', 'combatSimBestiaryPlanHours'],
    ['settings', 'combatSimBestiaryPlanMode'],
    ['settings', 'combatSimBestiaryPlanPoints'],
    ['settings', 'combatSimBestiaryPlanTotal'],
    ['settings', 'combatSimBestiaryPlanTolerance'],
    ['settings', 'combatSimBestiaryPlanMinClear'],
    ['settings', 'combatSimPartyRoster'],
    ['combatExport', 'combatSimUpgradeResults'],
    ['combatExport', 'zoneSimRates'],
    ['combatExport', 'allZonesSnapshot'],
    ['combatExport', 'simConsumableRates'],
    ['combatExport', 'simConsumableRatesByZone'],
];

/**
 * Simulator keys a pull still latches, on purpose: nothing re-reads them under a running page,
 * so taking a pulled copy without a reload would leave the page on the old one
 */
const LATCHED = [
    // A built editor keeps the player's scenario; a pulled pick is read at the next build
    ['settings', 'simEditorLoadoutName'],
    // Its id travels with the name and is read at the same moment
    ['settings', 'simEditorLoadoutId'],
];

describe('every simulator key a pull writes is live-safe', () => {
    test.each(LATCHED)('%s / %s is not, and still latches', (store, base) => {
        expect(isLiveSafeKey(store, base)).toBe(false);
        expect(isLiveSafeKey(store, `${base}_123`)).toBe(false);
    });

    test.each(KEYS)('%s / %s, bare and scoped', (store, base) => {
        expect(isLiveSafeKey(store, base)).toBe(true);
        expect(isLiveSafeKey(store, `${base}_123`)).toBe(true);
    });

    test('every storage key constant the two panels declare is in the table', () => {
        const here = dirname(fileURLToPath(import.meta.url));
        // Panel geometry lives in `panelGeometry` / `panelOpenState`, under these names only as ids
        const notStorageKeys = new Set(['labSimPanel', 'combatSimPanel']);
        const listed = new Set([...KEYS.map(([, base]) => base), ...LATCHED.map(([, base]) => base)]);
        const declared = [];
        for (const file of ['lab-sim-ui.js', 'combat-sim-ui.js', 'sim-editor.js', 'party-roster.js']) {
            const text = readFileSync(join(here, file), 'utf8');
            for (const match of text.matchAll(/^const \w+ = '((?:labSim|combatSim|simEditor)[\w-]*)';/gm)) {
                if (!notStorageKeys.has(match[1])) declared.push(match[1]);
            }
        }
        expect(declared.length).toBeGreaterThan(20);
        expect(declared.filter((base) => !listed.has(base))).toEqual([]);
    });
});

describe('a pull of the simulator keys', () => {
    beforeEach(() => {
        db = new Map([
            ['settings', new Map()],
            ['combatExport', new Map()],
        ]);
        storageMock.finishRestore.mockClear();
    });

    test('latches nothing, so no reload is advised', async () => {
        const payload = await exportEverything();
        payload.stores = {
            settings: {
                labSimUpgradeScope_123: { mode: 'all', monsters: [] },
                labSimSkillingTargetClear_123: 80,
                labSimComparisonRuns_123: [{ id: 'a', timestamp: 1 }],
                combatSimUpgradeModes_123: ['equipment'],
                combatSimBestiaryPlanHours: 12,
                combatSimTriggerLastResult_123: { signature: 's', savedAt: 5, result: {} },
            },
            combatExport: {
                zoneSimRates_123: { version: 1, rates: {} },
                'labSimUpgradeResults-fullkit_123': { savedAt: 2, data: { results: [] } },
            },
        };

        const result = await importEverything(payload, { liveSafeMerge: true });

        expect(db.get('settings').get('combatSimBestiaryPlanHours')).toBe(12);
        expect(db.get('combatExport').get('zoneSimRates_123')).toEqual({ version: 1, rates: {} });
        expect(result.latched).toBe(0);
        expect(storageMock.finishRestore).not.toHaveBeenCalled();
    });

    test('a comparison store takes the pulled runs on reload', async () => {
        const comparison = new LabComparisonStore();
        await comparison.load();
        expect(comparison.runs).toEqual([]);

        db.get('settings').set('labSimComparisonRuns_123', [
            { id: 'a', timestamp: 1, settings: {}, metrics: { winRate: 0.5 } },
            { id: 'b', timestamp: 2, settings: {}, metrics: { winRate: 0.6 } },
        ]);
        db.get('settings').set('labSimComparisonBaseline_123', 'b');
        await comparison.reload();

        expect(comparison.runs.map((run) => run.id)).toEqual(['a', 'b']);
        expect(comparison.baselineId).toBe('b');
    });

    test('a run recorded while a reload reads is kept, on screen and in the last write', async () => {
        const run = (id, timestamp) => ({ id, timestamp, settings: {}, metrics: { winRate: 0.5 } });
        db.get('settings').set('labSimComparisonRuns_123', [run('old', 1)]);
        const comparison = new LabComparisonStore();
        await comparison.load();

        // The pull has landed; the reload's read is held open while a run is recorded
        db.get('settings').set('labSimComparisonRuns_123', [run('old', 1), run('pulled', 2)]);
        const writes = [];
        const realGet = storageMock.get;
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        storageMock.get = async (...args) => {
            await gate;
            return realGet(...args);
        };
        // A queued write: the read cannot see it, and it lands in order after everything before it
        storageMock.set = async (key, value) => {
            writes.push([key, value]);
            return true;
        };
        try {
            const reloading = comparison.reload();
            // Waits for the read, so it is let go before either is awaited
            const adding = comparison.add(run('mine', 3));
            release();
            await Promise.all([reloading, adding]);
        } finally {
            storageMock.get = realGet;
            delete storageMock.set;
        }

        const ids = (list) => list.map((entry) => entry.id);
        expect(ids(comparison.runs)).toEqual(['old', 'pulled', 'mine']);
        const lastRuns = writes.filter(([key]) => key === 'labSimComparisonRuns_123').at(-1)[1];
        expect(ids(lastRuns)).toEqual(['old', 'pulled', 'mine']);
    });

    /**
     * Run one change while a reload's read is held open, then let the read finish.
     * @returns {Promise<{comparison: Object, writes: Array}>}
     */
    async function changeDuringReload(change) {
        const run = (id, timestamp) => ({ id, timestamp, settings: {}, metrics: { winRate: 0.5 } });
        db.get('settings').set('labSimComparisonRuns_123', [run('old', 1), run('gone', 2)]);
        const comparison = new LabComparisonStore();
        await comparison.load();

        // The pull has landed: another device deleted `gone` and recorded `pulled`
        db.get('settings').set('labSimComparisonRuns_123', [run('old', 1), run('pulled', 3)]);
        const writes = [];
        const realGet = storageMock.get;
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        storageMock.get = async (...args) => {
            await gate;
            return realGet(...args);
        };
        storageMock.set = async (key, value) => {
            writes.push([key, value]);
            return true;
        };
        try {
            const reloading = comparison.reload();
            const changing = change(comparison);
            release();
            await Promise.all([reloading, changing]);
        } finally {
            storageMock.get = realGet;
            delete storageMock.set;
        }
        return { comparison, writes };
    }

    const ids = (list) => list.map((entry) => entry.id);
    const lastRunsWrite = (writes) => writes.filter(([key]) => key === 'labSimComparisonRuns_123').at(-1)?.[1];

    test('a run deleted while a reload reads does not bring back the run the pull deleted', async () => {
        const { comparison, writes } = await changeDuringReload((store) => store.remove('old'));

        expect(ids(comparison.runs)).toEqual(['pulled']);
        expect(ids(lastRunsWrite(writes))).toEqual(['pulled']);
    });

    test('a clear while a reload reads leaves nothing, and writes no pre-pull list', async () => {
        const { comparison, writes } = await changeDuringReload((store) => store.clear());

        expect(comparison.runs).toEqual([]);
        expect(lastRunsWrite(writes)).toEqual([]);
        expect(writes.some(([, value]) => Array.isArray(value) && ids(value).includes('gone'))).toBe(false);
    });

    test('a baseline pinned while a reload reads is pinned on the pulled list', async () => {
        const { comparison, writes } = await changeDuringReload((store) => store.setBaseline('old'));

        expect(ids(comparison.runs)).toEqual(['old', 'pulled']);
        expect(comparison.baselineId).toBe('old');
        expect(writes.some(([, value]) => Array.isArray(value) && ids(value).includes('gone'))).toBe(false);
    });
});

describe('the folds', () => {
    test('a single choice takes the incoming value', () => {
        expect(incomingWins('a', 'b')).toBe('b');
        expect(incomingWins({ x: 1 }, null)).toBe(null);
    });

    test('the trigger choices keep both sides’ fields, the incoming one winning a shared field', () => {
        expect(mergeFieldRecord({ scope: 'me', precision: 'fast' }, { scope: 'party', objective: 'xp' })).toEqual({
            scope: 'party',
            precision: 'fast',
            objective: 'xp',
        });
        expect(mergeFieldRecord({ scope: 'me' }, null)).toEqual({ scope: 'me' });
    });

    test('a saved result: the later save wins, and a clear travels', () => {
        const older = { savedAt: 1, data: 'old' };
        const newer = { savedAt: 2, data: 'new' };
        expect(laterSavedAtWins(newer, older)).toBe(newer);
        expect(laterSavedAtWins(older, newer)).toBe(newer);
        expect(laterSavedAtWins(newer, { savedAt: 2, data: 'tie' }).data).toBe('tie');
        // Clear writes null, and a pull of it (or an upload of it) clears the other side
        expect(laterSavedAtWins(newer, null)).toBe(null);
        expect(laterSavedAtWins(null, older)).toBe(older);
    });

    test('the comparison runs are taken whole, so a removed run stays removed', () => {
        const kept = [{ id: 'b', timestamp: 2 }];
        // This device removed run a and only it moved; the sync then folds with this device as the incoming side
        expect(mergeLabComparison([{ id: 'a', timestamp: 1 }, ...kept], kept)).toBe(kept);
    });

    test('single-zone rates are joined by zone, the later save winning one both have', () => {
        const local = {
            version: 1,
            rates: { 'z1|0|0': { savedAt: 5, encountersPerHour: 10 }, 'z2|0|0': { savedAt: 1, encountersPerHour: 1 } },
        };
        const incoming = JSON.stringify({
            version: 1,
            rates: { 'z1|0|0': { savedAt: 3, encountersPerHour: 7 }, 'z3|0|0': { savedAt: 4, encountersPerHour: 3 } },
        });
        const merged = mergeZoneSimRates(local, incoming);
        expect(merged.rates['z1|0|0'].encountersPerHour).toBe(10);
        expect(Object.keys(merged.rates).sort()).toEqual(['z1|0|0', 'z2|0|0', 'z3|0|0']);
        expect(mergeZoneSimRates(local, 'not json')).toBe(local);
    });

    test('the all-zones snapshot and the last-run consumable rates are taken whole, the later run winning', () => {
        const stamp = scriptVersion();
        const older = { savedAt: 1, scriptVersion: stamp, zones: [{ zoneHrid: 'a' }] };
        const newer = { savedAt: 2, scriptVersion: stamp, zones: [{ zoneHrid: 'b' }] };
        for (const fold of [mergeAllZonesSnapshot, mergeSimConsumableRates]) {
            expect(fold(older, newer)).toBe(newer);
            expect(fold(newer, older)).toBe(newer);
            // A tie goes to the incoming side
            const tie = { ...newer, zones: [{ zoneHrid: 'c' }] };
            expect(fold(newer, tie)).toBe(tie);
            // An unreadable side never beats a readable one
            expect(fold(older, 'not json')).toBe(older);
            expect(fold(null, older)).toBe(older);
        }
    });

    test('a record another build wrote never displaces one this build can read, however late it was saved', () => {
        const mine = { savedAt: 1, scriptVersion: scriptVersion() };
        const foreign = { savedAt: 99, scriptVersion: `${scriptVersion()}-other` };
        expect(mergeAllZonesSnapshot(mine, foreign)).toBe(mine);
        expect(mergeSimConsumableRates(foreign, mine)).toBe(mine);
        // Neither readable: the later one, as a whole-key write would leave it
        expect(mergeAllZonesSnapshot(foreign, { savedAt: 100 })).toEqual({ savedAt: 100 });
    });

    test('consumable rates by zone are joined by zone, the later run winning one both have', () => {
        const stamp = scriptVersion();
        const local = {
            'z1|0': { savedAt: 5, scriptVersion: stamp, perHour: { food: 10 } },
            'z2|0': { savedAt: 1, scriptVersion: stamp, perHour: { food: 1 } },
        };
        const incoming = {
            'z1|0': { savedAt: 3, scriptVersion: stamp, perHour: { food: 7 } },
            'z3|0': { savedAt: 4, scriptVersion: stamp, perHour: { food: 3 } },
        };
        const merged = mergeSimConsumableRatesByZone(local, incoming);
        expect(merged['z1|0'].perHour.food).toBe(10);
        expect(Object.keys(merged).sort()).toEqual(['z1|0', 'z2|0', 'z3|0']);
        expect(mergeSimConsumableRatesByZone(local, 'not json')).toBe(local);
        expect(mergeSimConsumableRatesByZone(null, incoming)).toBe(incoming);
    });

    test('single-zone rates keep the newest hundred', () => {
        const rates = (from, count) =>
            Object.fromEntries(Array.from({ length: count }, (_, i) => [`z${from + i}|0|0`, { savedAt: from + i }]));
        const merged = mergeZoneSimRates({ version: 1, rates: rates(0, 80) }, { version: 1, rates: rates(80, 40) });
        expect(Object.keys(merged.rates)).toHaveLength(100);
        expect(merged.rates['z0|0|0']).toBeUndefined();
        expect(merged.rates['z119|0|0']).toBeDefined();
    });
});

describe('the grouped-save memo', () => {
    test('a key is written only when its value moved from what was last seen stored', () => {
        const memo = new StoredValueMemo();
        expect(memo.differs('k', 1)).toBe(true);
        memo.remember('k', { b: 1, a: 2 });
        expect(memo.differs('k', { a: 2, b: 1 })).toBe(false);
        expect(memo.differs('k', { a: 3, b: 1 })).toBe(true);
        memo.clear();
        expect(memo.differs('k', { a: 2, b: 1 })).toBe(true);
    });

    test('pulledNames picks the panel’s keys out of what a pull wrote', () => {
        const names = pulledNames({ settings: ['a_1', 'b_2'] }, 'settings', { a: 'a_1', b: 'b_1', c: null });
        expect([...names]).toEqual(['a']);
    });
});

describe('basket B across devices (#1288)', () => {
    // Replays operations on a stored basket, as `replayBudgetOps` in combat-sim-ui.js does
    const pairs = (list) => new Map((list || []).filter((p) => Array.isArray(p) && p[0]).map(([i, l]) => [i, l]));
    const replay = (rec, ops) => {
        const pins = pairs(rec?.B?.pins);
        const excludes = pairs(rec?.B?.excludes);
        for (const id of pins.keys()) excludes.delete(id);
        for (const [act, id] of ops) {
            if (act === 'pin') {
                excludes.delete(id);
                pins.set(id, id.toUpperCase());
            } else if (act === 'exclude') {
                pins.delete(id);
                excludes.set(id, id.toUpperCase());
            } else if (act === 'unpin') pins.delete(id);
            else if (act === 'include') excludes.delete(id);
        }
        return { pins, excludes };
    };
    // This build's save of basket B (`_mergeBasketsRecord`'s B part)
    const newWrite = (rec, ops, now) => {
        const b = stampBasketB(rec, replay(rec, ops), now);
        return { ...rec, v: 1, B: b.B, [BASKET_B_STAMPS]: b.stamps, at: { ...(rec?.at || {}), B: b.stamps.at } };
    };
    // HEAD's save and fold before #1288, in what they do to B: the older build in a mixed fleet
    const oldWrite = (rec, ops, now) => {
        const b = replay(rec, ops);
        return {
            ...rec,
            v: 1,
            B: { pins: [...b.pins], excludes: [...b.excludes] },
            at: { ...(rec?.at || {}), B: now },
        };
    };
    const oldFold = (local, incoming) => {
        const stamp = (rec, part) => Number(rec.at?.[part]) || 0;
        const out = { ...local, ...incoming, names: {}, saved: {}, at: {} };
        const from = stamp(local, 'B') > stamp(incoming, 'B') ? local : incoming;
        if (from.B !== undefined) out.B = from.B;
        if (stamp(from, 'B')) out.at.B = stamp(from, 'B');
        return out;
    };
    const pinned = (rec) => (rec?.B?.pins || []).map(([id]) => id).sort();
    const excluded = (rec) => (rec?.B?.excludes || []).map(([id]) => id).sort();
    const start = () => newWrite({ v: 1 }, [['pin', 'x']], 1);

    test('an unpin on one device stays unpinned when another device pins something else', () => {
        let gist = start();
        let d1 = gist;
        let d2 = gist;
        d1 = newWrite(d1, [['unpin', 'x']], 10);
        d1 = mergeBudgetBaskets(d1, gist);
        gist = d1;
        d2 = newWrite(d2, [['pin', 'y']], 20);
        d2 = mergeBudgetBaskets(d2, gist);
        gist = d2;
        expect(pinned(gist)).toEqual(['y']);
        // The pull back onto the first device agrees
        expect(pinned(mergeBudgetBaskets(d1, gist))).toEqual(['y']);
    });

    test('a pin on one device survives a later, unrelated edit on another', () => {
        let gist = start();
        const d1 = newWrite(gist, [['pin', 'z']], 10);
        gist = mergeBudgetBaskets(d1, gist);
        const d2 = newWrite(start(), [['exclude', 'w']], 20);
        gist = mergeBudgetBaskets(d2, gist);
        expect(pinned(gist)).toEqual(['x', 'z']);
        expect(excluded(gist)).toEqual(['w']);
    });

    test('three devices folded in any order and either argument order give the same basket', () => {
        const base = newWrite(
            { v: 1 },
            [
                ['pin', 'a'],
                ['pin', 'b'],
                ['exclude', 'c'],
            ],
            1
        );
        const r1 = newWrite(
            base,
            [
                ['unpin', 'a'],
                ['pin', 'd'],
            ],
            10
        );
        const r2 = newWrite(
            base,
            [
                ['pin', 'e'],
                ['exclude', 'b'],
            ],
            20
        );
        const r3 = newWrite(
            base,
            [
                ['include', 'c'],
                ['pin', 'a'],
                ['pin', 'f'],
            ],
            5
        );
        const orders = [
            [r1, r2, r3],
            [r1, r3, r2],
            [r2, r1, r3],
            [r2, r3, r1],
            [r3, r1, r2],
            [r3, r2, r1],
        ];
        const results = [];
        for (const [p, q, r] of orders) {
            results.push(mergeBudgetBaskets(mergeBudgetBaskets(p, q), r));
            results.push(mergeBudgetBaskets(r, mergeBudgetBaskets(q, p)));
        }
        for (const out of results) {
            // a: unpinned at 10 beats re-pinned at 5; b: excluded at 20; c: included at 5; d, e, f pinned
            expect(pinned(out)).toEqual(['d', 'e', 'f']);
            expect(excluded(out)).toEqual(['b']);
            expect(out.B).toEqual(results[0].B);
        }
    });

    test('a record folded with itself is unchanged, and a tie of stamps does not depend on the argument order', () => {
        const rec = newWrite(
            { v: 1 },
            [
                ['pin', 'a'],
                ['exclude', 'b'],
            ],
            7
        );
        const self = mergeBudgetBaskets(rec, rec);
        expect(self.B).toEqual(rec.B);
        expect(self[BASKET_B_STAMPS]).toEqual(rec[BASKET_B_STAMPS]);
        const pin = newWrite(rec, [['pin', 'c']], 9);
        const exclude = newWrite(rec, [['exclude', 'c']], 9);
        expect(mergeBudgetBaskets(pin, exclude).B).toEqual(mergeBudgetBaskets(exclude, pin).B);
        expect(pinned(mergeBudgetBaskets(pin, exclude))).toContain('c');
    });

    test('duplicate ids and an id both pinned and excluded read as one pin', () => {
        const damaged = {
            v: 1,
            B: {
                pins: [
                    ['a', 'A'],
                    ['a', 'A'],
                    ['b', 'B'],
                ],
                excludes: [
                    ['b', 'B'],
                    ['c', 'C'],
                    ['c', 'C'],
                ],
            },
            at: { B: 5 },
        };
        const out = mergeBudgetBaskets(damaged, newWrite(damaged, [], 6));
        expect(pinned(out)).toEqual(['a', 'b']);
        expect(excluded(out)).toEqual(['c']);
    });

    test('a record from before the stamps is read whole as of its stamp, either side', () => {
        const legacy = { v: 1, B: { pins: [['x', 'X']], excludes: [] }, at: { B: 30 } };
        const stamped = newWrite(
            start(),
            [
                ['unpin', 'x'],
                ['pin', 'y'],
            ],
            20
        );
        // The legacy record's B is later: whole, as the older fold took it (y, unknown to it, as of 30 removed)
        expect(pinned(mergeBudgetBaskets(legacy, stamped))).toEqual(['x']);
        expect(pinned(mergeBudgetBaskets(stamped, legacy))).toEqual(['x']);
        // Earlier: the stamped record's per-id changes after it win
        const early = { ...legacy, at: { B: 15 } };
        expect(pinned(mergeBudgetBaskets(early, stamped))).toEqual(['y']);
        expect(pinned(mergeBudgetBaskets(stamped, early))).toEqual(['y']);
    });

    test('a mixed fleet never does worse than the older build did alone', () => {
        // Device O runs the older build. It pins o at 30 over a stamped record it does not understand
        const base = newWrite(start(), [['pin', 'n']], 5);
        const n = newWrite(base, [['unpin', 'x']], 25);
        const o = oldWrite(base, [['pin', 'o']], 30);
        // The older fold, either argument order, then a new device folding its own record in
        for (const viaOld of [oldFold(n, o), oldFold(o, n)]) {
            const out = mergeBudgetBaskets(n, viaOld);
            // HEAD kept o's B whole (x back, o kept); the new fold gives that, never fewer of o's pins
            expect(pinned(out)).toEqual(pinned(oldFold(n, viaOld)));
            expect(pinned(out)).toContain('o');
        }
        // A new device folding the older device's record directly does what the older fold did with B
        expect(pinned(mergeBudgetBaskets(n, o))).toEqual(pinned(oldFold(n, o)));
        // The older build renames and edits after a new fold: its stale stamps are not trusted, B is kept whole
        const folded = mergeBudgetBaskets(n, o);
        const renamed = { ...oldWrite(folded, [['unpin', 'o']], 40), names: { A: '', B: 'Push' } };
        expect(pinned(mergeBudgetBaskets(folded, renamed))).toEqual(pinned(renamed));
        // And once two new builds write again, they merge id by id
        const n1 = newWrite(mergeBudgetBaskets(folded, renamed), [['pin', 'p']], 50);
        const n2 = newWrite(mergeBudgetBaskets(folded, renamed), [['pin', 'q']], 60);
        expect(pinned(mergeBudgetBaskets(n1, n2))).toEqual([...pinned(renamed), 'p', 'q'].sort());
    });

    test('an operation that leaves an id as stored keeps its stamp, so it never outdates a later change', () => {
        const base = start();
        // Another device unpinned x at 20; this tab replays its own pin of x, already stored, at 30
        const other = newWrite(base, [['unpin', 'x']], 20);
        const replayed = newWrite(base, [['pin', 'x']], 30);
        expect(replayed[BASKET_B_STAMPS].ids.x).toEqual(['pin', 1]);
        expect(pinned(mergeBudgetBaskets(replayed, other))).toEqual([]);
    });

    test('an edit outranks the state it was made over, even one stamped by a clock that runs ahead', () => {
        // Another device's clock runs ahead: x pinned at 1000, then this device unpins x at 500
        const ahead = newWrite({ v: 1 }, [['pin', 'x']], 1000);
        const unpinned = newWrite(ahead, [['unpin', 'x']], 500);
        expect(pinned(mergeBudgetBaskets(unpinned, ahead))).toEqual([]);
        expect(pinned(mergeBudgetBaskets(ahead, unpinned))).toEqual([]);
        // A re-pin over a tombstone stamped ahead
        const gone = newWrite(ahead, [['unpin', 'x']], 2000);
        const repinned = newWrite(gone, [['pin', 'x']], 600);
        expect(pinned(mergeBudgetBaskets(repinned, gone))).toEqual(['x']);
        expect(pinned(mergeBudgetBaskets(gone, repinned))).toEqual(['x']);
        // A new pin over a record whose whole-B floor is ahead
        const legacy = { v: 1, B: { pins: [['a', 'A']], excludes: [] }, at: { B: 3000 } };
        const added = newWrite(legacy, [['pin', 'y']], 700);
        expect(pinned(mergeBudgetBaskets(added, legacy))).toEqual(['a', 'y']);
        expect(pinned(mergeBudgetBaskets(legacy, added))).toEqual(['a', 'y']);
    });
});
