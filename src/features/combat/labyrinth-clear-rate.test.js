/** @vitest-environment happy-dom */

/**
 * Tests for Labyrinth Clear Rate live-estimate math
 */

import { describe, test, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { afterPatchData, beforePatchData, countedUnder } from '../../__fixtures__/labyrinth-rules.js';
import { resetServerClock, learnServerClock } from '../../core/server-clock.js';

import { buildLabyrinthUpdated, buildLabyrinthRoomProgress } from '../../__fixtures__/wire/labyrinth.js';
import { SUPPLY_HRIDS } from './labyrinth-supplies.js';
import { roomXpPerHour } from './labyrinth-formulas.js';

/** Gear the mocked loadoutSnapshot reports; mutated in place (see setGear) so
 *  every holder of the mocked default export sees updates */
const gear = vi.hoisted(() => ({ snapshots: {}, ready: true, waiters: [], listeners: [] }));

/** Guild shrine data the mocked adapter and data manager report */
const shrines = vi.hoisted(() => ({ detailMap: {}, owned: {} }));
/** The labyrinth monster list the adapter reports; empty means "unreadable" to the fingerprint */
const labMonsters = vi.hoisted(() => ({ list: [] }));

/** Community buff levels the mocked data manager reports, by buff hrid */
const community = vi.hoisted(() => ({ levels: {} }));
const ownedTalismans = vi.hoisted(() => ({ list: [], slotted: [] }));

/** Backing store for the mocked storage module: `${storeName}:${key}` -> value */
const db = vi.hoisted(() => ({ map: new Map(), unavailable: false, hold: null }));

/** The mocked inventory the supply reader sees */
const bag = vi.hoisted(() => ({ items: null }));

/** What the mocked marketplace client knows */
const market = vi.hoisted(() => ({ loaded: false, prices: {} }));

/** The gear the mocked data manager reports as worn: slot hrid -> character item */
const worn = vi.hoisted(() => ({ map: new Map() }));

/** Callbacks registered through the mocked config.onSettingChange */
const settingWatchers = vi.hoisted(() => []);

/** Backing store for the mocked config's settings */
const settings = vi.hoisted(() => ({ map: new Map() }));

vi.mock('../../core/config.js', () => ({
    default: {
        // Everything on but the one that is off by default and simulates on its own
        getSetting: vi.fn((key) => key !== 'labyrinthSimHiddenRooms'),
        setSetting: vi.fn(),
        // Records each watcher so a test can fire a setting change; returns its unsubscribe
        onSettingChange: vi.fn((key, cb) => {
            settingWatchers.push({ key, cb });
            return () => {
                const i = settingWatchers.findIndex((w) => w.cb === cb);
                if (i >= 0) settingWatchers.splice(i, 1);
            };
        }),
        getSettingValue: (key, fallback) => (settings.map.has(key) ? settings.map.get(key) : fallback),
        setSettingValue: (key, value) => settings.map.set(key, value),
        Z_NOTIFICATION: 10500,
        Z_FLOATING_PANEL: 10100,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn(),
        register: vi.fn(),
        // Mirrors the real DOMObserver.onReady in its already-attached steady state
        onReady: vi.fn((name, callback) => {
            callback();
            return () => {};
        }),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getCurrentCharacterId: vi.fn(() => 'me'),
        getCurrentCharacterGameMode: vi.fn(() => 'standard'),
        getSkills: vi.fn(() => []),
        getInitClientData: vi.fn(() => null),
        // The community buff levels the server is running, which the skilling
        // metrics and the combat experience award both read live
        getCommunityBuffLevel: (hrid) => community.levels[hrid] || 0,
        getCharacterTalismans: () => ownedTalismans.list,
        getSlottedTalismans: () => ownedTalismans.slotted,
        getCharacterGuildBuffLevel: (hrid) => shrines.owned[hrid] || 0,
        getInventory: () => bag.items,
        getEquipment: () => new Map(worn.map),
        characterData: null,
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildPlayerDTO: vi.fn(),
    buildGameDataPayload: vi.fn(),
    applyLoadoutSnapshotToDTO: vi.fn(),
    getLabyrinthMonsters: () => labMonsters.list,
    getCommunityBuffs: () => ({ mooPass: false, comExp: 0, comDrop: 0 }),
    getGuildBuffDetailMap: () => shrines.detailMap,
    applyGuildBuffLevel: (buffs, detail, level) => [
        ...buffs.filter((b) => b.typeHrid !== detail.buffs[0].typeHrid),
        { typeHrid: detail.buffs[0].typeHrid, flatBoost: detail.buffs[0].flatBoost * level, ratioBoost: 0 },
    ],
}));
/** Records worker-level cancellation, which is what a Cancel press has to reach */
// Wrapped, not replaced: the real panel still runs, the spy only records the call
const distributionSpy = vi.hoisted(() => ({ refresh: null }));
vi.mock('./labyrinth-room-distribution.js', async (importOriginal) => {
    const actual = await importOriginal();
    distributionSpy.refresh = vi.fn(actual.refreshRoomDistribution);
    return { ...actual, refreshRoomDistribution: distributionSpy.refresh };
});

const cancelSpy = vi.hoisted(() => ({ fn: vi.fn(), inFlight: false }));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    getMaxWorkers: vi.fn(() => 1),
    runLabyrinthSimulation: vi.fn(),
    runBlindBuffProbe: vi.fn(),
    runPlayerStatProbe: vi.fn(),
    cancelSimulation: cancelSpy.fn,
    isSimulationInFlight: () => cancelSpy.inFlight,
}));
// The supply planner asks the market what a missing shroud would cost. Importing
// the real client drags in the socket connection state, which is a lot of
// machinery for a note that these suites never assert on.
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => market.loaded, getPrice: (hrid) => market.prices[hrid] || null },
}));
// snapshots/resolveEquipment back the persisted-combat-cache gear fingerprint below;
// the rest of this file never touches loadout-snapshot, so {} was enough before it
// The test server reads as having talismans even without the table; a test flips this
const server = vi.hoisted(() => ({ test: true }));
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => server.test,
}));
vi.mock('./loadout-snapshot.js', () => ({
    default: {
        snapshots: gear.snapshots,
        // The store's load state, which the DTO builder and the cold-start
        // cache seeding both gate on — `gear.ready` is flipped per test
        get snapshotsReady() {
            return gear.ready;
        },
        whenReady: () => (gear.ready ? Promise.resolve(true) : new Promise((resolve) => gear.waiters.push(resolve))),
        onUpdate: (fn) => gear.listeners.push(fn),
        offUpdate: (fn) => {
            gear.listeners = gear.listeners.filter((l) => l !== fn);
        },
        resolveEquipment: (snapshot) => snapshot?.equipment || [],
        // The loadout's own equipment Map, which carries the loadout's talisman bonuses; a test hands one over
        equipmentMapOf: (snapshot) => snapshot?.equipmentMap ?? new Map(),
    },
}));
// The persisted-combat-cache suite drives this store directly; every other
// suite in this file is pure math and never touches it
const dbGet = async (key, storeName = 'settings', defaultValue = null) => {
    const stored = db.map.get(`${storeName}:${key}`);
    return stored === undefined || stored === null ? defaultValue : stored;
};
const dbSet = async (key, value, storeName = 'settings') => {
    if (db.unavailable) return false;
    db.map.set(`${storeName}:${key}`, value);
    return true;
};
/** The probe the persisted-record discipline reads through: null when storage cannot be read */
const dbTryGet = async (key, storeName = 'settings') => {
    // A read left open, so a test can land a character switch inside one
    if (db.hold) await db.hold;
    if (db.unavailable) return null;
    const stored = db.map.get(`${storeName}:${key}`);
    return stored === undefined || stored === null
        ? { found: false, value: null }
        : { found: true, value: structuredClone(stored) };
};

vi.mock('../../core/storage.js', () => ({
    default: {
        get: dbGet,
        getJSON: dbGet,
        tryGet: dbTryGet,
        set: dbSet,
        setJSON: dbSet,
        delete: async (key, storeName = 'settings') => db.map.delete(`${storeName}:${key}`),
        getAllKeys: async () => [],
    },
}));

const { default: labyrinthClearRate, badgeNeedsStrip } = await import('./labyrinth-clear-rate.js');
const { isBeaconReveal } = await import('./labyrinth-supplies.js');
const { clampPrecisionPct } = await import('./labyrinth-sim-cache.js');
const { default: configMock } = await import('../../core/config.js');
const { COMBAT_CACHE_STORAGE_VERSION } = await import('./labyrinth-sim-cache.js');
const { registeredCommands, resetCommands } = await import('../../utils/command-registry.js');

// `db.unavailable` is a switch the storage-failure tests throw and, being module
// state, one they would otherwise leave thrown for whatever runs next — which
// reads as "the write silently did nothing" several suites away. Turned off
// here so it only lasts the test that wanted it.
afterEach(() => {
    db.unavailable = false;
});

describe('normalizeChance', () => {
    test('passes through ratios and converts percent-form values', () => {
        expect(labyrinthClearRate.normalizeChance(0.8)).toBe(0.8);
        expect(labyrinthClearRate.normalizeChance(80)).toBe(0.8);
        expect(labyrinthClearRate.normalizeChance(1)).toBe(1);
        expect(labyrinthClearRate.normalizeChance(0)).toBe(0);
        expect(labyrinthClearRate.normalizeChance(-5)).toBe(0);
        expect(labyrinthClearRate.normalizeChance(undefined)).toBe(0);
    });
});

describe('clear-chance Markov math', () => {
    test('guaranteed success clears exactly when enough attempts remain', () => {
        // Needs 10 successes (100 work / 10 per success) with 100% success rate
        const enough = labyrinthClearRate.computeNonEnhancingClearStats(10, 1, 0, 10, 100);
        expect(enough.clearChance).toBeCloseTo(1, 9);
        expect(enough.expectedAttemptsOnClear).toBeCloseTo(10, 9);

        const tooFew = labyrinthClearRate.computeNonEnhancingClearStats(9, 1, 0, 10, 100);
        expect(tooFew.clearChance).toBe(0);
    });

    test('double progress halves the required attempts', () => {
        // 100% success and 100% double: 10 units in 5 attempts
        const result = labyrinthClearRate.computeNonEnhancingClearStats(5, 1, 1, 10, 100);
        expect(result.clearChance).toBeCloseTo(1, 9);
        expect(result.expectedAttemptsOnClear).toBeCloseTo(5, 9);
    });

    test('enhancing walk reaches the target only with enough attempts', () => {
        const enough = labyrinthClearRate.computeEnhancingClearStats(5, 1, 0, 5, 0);
        expect(enough.clearChance).toBeCloseTo(1, 9);

        const tooFew = labyrinthClearRate.computeEnhancingClearStats(4, 1, 0, 5, 0);
        expect(tooFew.clearChance).toBe(0);
    });

    test('enhancing failures walk the level back down', () => {
        // 50% success from level 0 to 1 in one attempt = 0.5
        const oneShot = labyrinthClearRate.computeEnhancingClearStats(1, 0.5, 0, 1, 0);
        expect(oneShot.clearChance).toBeCloseTo(0.5, 9);
    });
});

describe('computeLiveEstimate', () => {
    const baseMessage = {
        targetLevel: null,
        successRate: 0.8,
        doubleProgressChance: 0.1,
        actionTimeMs: 10000,
        actionCounter: 2,
        currentWorkValue: 30,
        targetWorkValue: 100,
        progressPerAction: 10,
    };

    test('computes a skilling estimate with remaining attempts', () => {
        const estimate = labyrinthClearRate.computeLiveEstimate(baseMessage);
        expect(estimate.isEnhancing).toBe(false);
        expect(estimate.totalAttempts).toBe(12);
        expect(estimate.attemptsLeft).toBe(10);
        expect(estimate.clearChance).toBeGreaterThan(0);
        expect(estimate.clearChance).toBeLessThanOrEqual(1);
    });

    test('percent-form success rates produce the same estimate as ratios', () => {
        const ratioEstimate = labyrinthClearRate.computeLiveEstimate(baseMessage);
        const percentEstimate = labyrinthClearRate.computeLiveEstimate({
            ...baseMessage,
            successRate: 80,
            doubleProgressChance: 10,
        });
        expect(percentEstimate.clearChance).toBeCloseTo(ratioEstimate.clearChance, 9);
    });

    test('detects enhancing rooms from targetLevel', () => {
        const estimate = labyrinthClearRate.computeLiveEstimate({
            ...baseMessage,
            targetLevel: 5,
            currentEnhLevel: 2,
            actionTimeMs: 8000,
        });
        expect(estimate.isEnhancing).toBe(true);
        expect(estimate.currentLevel).toBe(2);
        expect(estimate.targetLevel).toBe(5);
        expect(estimate.totalAttempts).toBe(15);
    });
});

describe('computeLiveEstimate with the server deadline (timeoutAt)', () => {
    // Real message: actionTimeMs 2578, timeoutAt 00:12:12.360Z
    const real = buildLabyrinthRoomProgress('afterOneAction');
    const deadline = Date.parse(real.timeoutAt);

    test('uses the deadline for the attempts that remain', () => {
        const estimate = labyrinthClearRate.computeLiveEstimate(real, deadline - 60000);
        expect(estimate.attemptsLeft).toBe(Math.floor(60000 / 2578));
        expect(estimate.totalAttempts).toBe(real.actionCounter + estimate.attemptsLeft);
    });

    test('falls back to the fixed room length without timeoutAt', () => {
        const { timeoutAt: _unused, ...manual } = real;
        const estimate = labyrinthClearRate.computeLiveEstimate(manual, deadline - 60000);
        expect(estimate.totalAttempts).toBe(Math.floor(120000 / 2578));
        expect(estimate.attemptsLeft).toBe(estimate.totalAttempts - real.actionCounter);
    });

    test('falls back when timeoutAt cannot be parsed', () => {
        const estimate = labyrinthClearRate.computeLiveEstimate({ ...real, timeoutAt: 'not a date' }, deadline - 60000);
        expect(estimate.totalAttempts).toBe(Math.floor(120000 / 2578));
    });

    test('falls back when the deadline has passed (a previous room)', () => {
        const estimate = labyrinthClearRate.computeLiveEstimate(real, deadline + 30000);
        expect(estimate.totalAttempts).toBe(Math.floor(120000 / 2578));
    });

    test('falls back when the deadline is further out than a room can last', () => {
        const estimate = labyrinthClearRate.computeLiveEstimate(real, deadline - 300000);
        expect(estimate.totalAttempts).toBe(Math.floor(120000 / 2578));
    });
});

describe('attachSkillingWhatIfs', () => {
    const buildBase = () => ({
        clearChance: 0.6,
        expectedSeconds: 90,
        xpPerRoom: 5000,
    });
    const metrics = { successBonus: 0, efficiencyBonus: 0.1, actionSpeedBonus: 0.05 };
    const params = {
        attempts: 12,
        successChance: 0.8,
        doubleChance: 0.05,
        levelBonus: 0,
        effectiveLevel: 110,
        progressPerSuccess: 121,
        targetProgress: 1000,
        roomLevel: 100,
    };

    test('adds what-if clear chances and XP/hour', () => {
        const result = buildBase();
        labyrinthClearRate.attachSkillingWhatIfs(result, metrics, params);

        expect(result.nextLevelClearChance).toBeGreaterThanOrEqual(0);
        expect(result.nextLevelClearChance).toBeLessThanOrEqual(1);
        expect(result.speedTierClearChance).toBeGreaterThanOrEqual(result.clearChance - 1e-9);
        expect(result.speedDelta).toBeGreaterThanOrEqual(0);
        // Time in the room, plus one second of travel to reach it. Retries
        // happen where you stand, so a room failed four times is still only
        // walked to once. Combat rooms are charged the same way.
        expect(result.xpPerHour).toBeCloseTo((5000 * 3600) / 91, 6);
    });

    test('efficiency tier reflects one fewer required progress unit', () => {
        const result = buildBase();
        labyrinthClearRate.attachSkillingWhatIfs(result, metrics, params);

        // 1000 target / 121 per success = 9 units needed; tier requires ceil(1000/8) = 125 per success
        expect(result.efficiencyDelta).toBeGreaterThan(0);
        expect(result.efficiencyTierClearChance).toBeGreaterThanOrEqual(0);
        expect(result.efficiencyTierClearChance).toBeLessThanOrEqual(1);
    });

    test('marks efficiency as optimal when one success clears the room', () => {
        const result = buildBase();
        labyrinthClearRate.attachSkillingWhatIfs(result, metrics, {
            ...params,
            progressPerSuccess: 1000,
            targetProgress: 1000,
        });
        expect(result.efficiencyDelta).toBeNull();
        expect(result.efficiencyTierClearChance).toBeNull();
    });
});

/**
 * combatCache is a plain Map that used to start empty on every reload. These
 * exercise the mirror written to the 'labyrinth' store — round-tripping
 * through it, dropping what TTL or a gear change make stale, and capping how
 * much of it survives.
 */
describe('persisted combat cache', () => {
    /** Replace the mocked loadoutSnapshot's gear in place, keeping the same object reference */
    function setGear(equipmentSnapshots) {
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        Object.assign(gear.snapshots, equipmentSnapshots);
    }

    const sword = { equipment: [{ itemHrid: '/items/sword', enhancementLevel: 5 }] };
    const axe = { equipment: [{ itemHrid: '/items/axe', enhancementLevel: 0 }] };

    const simResult = (over = {}) => ({
        clearChance: 0.75,
        expectedSeconds: 12,
        type: 'combat',
        winRate: 0.75,
        trials: 500,
        monsterHrid: '/monsters/imp',
        roomLevel: 200,
        ...over,
    });

    beforeEach(() => {
        db.map.clear();
        setGear({ 1: sword });
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate._combatCacheLoaded = false;
        labyrinthClearRate._snapshotFingerprint = null;
        // A flush left pending by an earlier test must not fire into this one
        clearTimeout(labyrinthClearRate._combatCacheFlushTimer);
        labyrinthClearRate._combatCacheFlushTimer = null;
        labyrinthClearRate._combatCacheDirty = false;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('round-trips a fresh sim through storage and back into the Map', async () => {
        const key = 'imp:200:1:1pp:';
        const result = simResult();
        labyrinthClearRate.combatCache.set(key, result);
        labyrinthClearRate._persistCombatCacheEntry(key, result);
        // What the end of a search does; a lone entry otherwise lands a second later
        labyrinthClearRate._flushCombatCache();

        // Simulate a reload: the in-memory Map starts empty again
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate._combatCacheLoaded = false;

        await labyrinthClearRate._loadCombatCache();

        const loaded = labyrinthClearRate.combatCache.get(key);
        expect(loaded).toMatchObject({ clearChance: 0.75, winRate: 0.75, fromPersistedCache: true });
        expect(Number.isFinite(loaded.computedAt)).toBe(true);
    });

    test('a teardown cancels the pending flush instead of emptying the arriving character’s cache', async () => {
        vi.useFakeTimers();
        const dm = await import('../../core/data-manager.js');
        const key = 'imp:200:1:1pp:';
        const result = simResult();
        labyrinthClearRate.combatCache.set(key, result);
        // Arms the one-second flush timer
        labyrinthClearRate._persistCombatCacheEntry(key, result);

        try {
            // feature-registry tears the feature down on `character_switching`,
            // which empties the map the flush rebuilds its list from...
            labyrinthClearRate.disable();
            dm.default.getCurrentCharacterId.mockReturnValue('iron456');

            // ...and the timer would fire a second later, with the id moved
            vi.advanceTimersByTime(2000);
            await Promise.resolve();

            expect(db.map.has('labyrinth:labyrinthCombatSimCache_iron456')).toBe(false);
        } finally {
            dm.default.getCurrentCharacterId.mockReturnValue('me');
        }
    });

    test('calling _loadCombatCache twice only reads storage once', async () => {
        const key = 'imp:200:1:1pp:';
        const result = simResult();
        labyrinthClearRate.combatCache.set(key, result);
        labyrinthClearRate._persistCombatCacheEntry(key, result);
        // What the end of a search does; a lone entry otherwise lands a second later
        labyrinthClearRate._flushCombatCache();
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheLoaded = false;

        await labyrinthClearRate._loadCombatCache();
        expect(labyrinthClearRate.combatCache.has(key)).toBe(true);

        labyrinthClearRate.combatCache.clear();
        await labyrinthClearRate._loadCombatCache(); // guarded — should not re-read
        expect(labyrinthClearRate.combatCache.has(key)).toBe(false);
    });

    test('drops an entry older than the TTL', async () => {
        const key = 'imp:200:1:1pp:';
        const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
        db.map.set('labyrinth:labyrinthCombatSimCache_me', {
            version: COMBAT_CACHE_STORAGE_VERSION,
            entries: [
                {
                    key,
                    result: simResult(),
                    computedAt: eightDaysAgo,
                    snapshotFingerprint: labyrinthClearRate._snapshotContentFingerprint(),
                },
            ],
        });

        await labyrinthClearRate._loadCombatCache();

        expect(labyrinthClearRate.combatCache.has(key)).toBe(false);
    });

    test('keeps an entry inside the TTL', async () => {
        const key = 'imp:200:1:1pp:';
        const oneHourAgo = Date.now() - 60 * 60 * 1000;
        db.map.set('labyrinth:labyrinthCombatSimCache_me', {
            version: COMBAT_CACHE_STORAGE_VERSION,
            entries: [
                {
                    key,
                    result: simResult(),
                    computedAt: oneHourAgo,
                    snapshotFingerprint: labyrinthClearRate._snapshotContentFingerprint(),
                },
            ],
        });

        await labyrinthClearRate._loadCombatCache();

        expect(labyrinthClearRate.combatCache.get(key)).toMatchObject({ fromPersistedCache: true });
    });

    test('a gear change clears the persisted store, not just the in-memory Map', () => {
        const key = 'imp:200:1:1pp:';
        const result = simResult();

        // Seed the invalidation baseline under the sword, then persist a sim
        labyrinthClearRate._invalidateIfInputsChanged();
        labyrinthClearRate.combatCache.set(key, result);
        labyrinthClearRate._persistCombatCacheEntry(key, result);
        // What the end of a search does; a lone entry otherwise lands a second later
        labyrinthClearRate._flushCombatCache();
        expect(db.map.get('labyrinth:labyrinthCombatSimCache_me').entries).toHaveLength(1);

        // Swap gear and re-check — this is the same path a real loadout
        // snapshot rebuild drives
        setGear({ 1: axe });
        const stale = labyrinthClearRate._invalidateIfInputsChanged();

        expect(stale).toBe(true);
        expect(labyrinthClearRate.combatCache.size).toBe(0);
        expect(db.map.get('labyrinth:labyrinthCombatSimCache_me').entries).toHaveLength(0);
    });

    test('a precision-only clear leaves the persisted store alone', () => {
        const key = 'imp:200:1:1pp:';
        const result = simResult();
        labyrinthClearRate._invalidateIfInputsChanged();
        labyrinthClearRate.combatCache.set(key, result);
        labyrinthClearRate._persistCombatCacheEntry(key, result);
        // What the end of a search does; a lone entry otherwise lands a second later
        labyrinthClearRate._flushCombatCache();

        // Mirrors what the precision-input handler does: only the in-memory
        // Map is wiped, because a different mode simply uses a different key
        labyrinthClearRate.combatCache.clear();

        expect(db.map.get('labyrinth:labyrinthCombatSimCache_me').entries).toHaveLength(1);
    });

    test('caps the persisted set to the most recent entries', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 0, 1));

        const total = 205;
        for (let i = 0; i < total; i++) {
            const key = `imp:${i}:1:1pp:`;
            const result = simResult({ roomLevel: i });
            labyrinthClearRate.combatCache.set(key, result);
            labyrinthClearRate._persistCombatCacheEntry(key, result);
            // Each second of quiet flushes the entries so far, as a real search would
            vi.advanceTimersByTime(1000);
        }

        const stored = db.map.get('labyrinth:labyrinthCombatSimCache_me');
        expect(stored.entries).toHaveLength(200);
        expect(labyrinthClearRate._combatCacheMeta.size).toBe(200);

        // The newest 200 survive, not an arbitrary 200 — the earliest 5 keys
        // (imp:0 through imp:4) are the ones the cap should have pushed out
        const keys = new Set(stored.entries.map((e) => e.key));
        expect(keys.has('imp:0:1:1pp:')).toBe(false);
        expect(keys.has('imp:4:1:1pp:')).toBe(false);
        expect(keys.has('imp:204:1:1pp:')).toBe(true);
    });

    describe('cache age display', () => {
        beforeEach(() => {
            document.body.innerHTML = '';
        });

        test('cacheAgeLabel reads back a relative age', () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 0));
            const computedAt = Date.now() - 2 * 60 * 60 * 1000;
            expect(labyrinthClearRate.cacheAgeLabel(computedAt)).toBe('cached 2h 0m ago');
        });

        test('a fresh (non-persisted) result gets no age note', () => {
            const el = document.createElement('div');
            labyrinthClearRate._appendCacheAgeNote(el, simResult());
            expect(el.textContent).toBe('');
        });

        test('a persisted result gets a subtle one-line age note', () => {
            const el = document.createElement('div');
            labyrinthClearRate._appendCacheAgeNote(el, {
                ...simResult(),
                fromPersistedCache: true,
                computedAt: Date.now() - 60 * 60 * 1000,
            });
            expect(el.children).toHaveLength(1);
            expect(el.textContent).toContain('cached');
            expect(el.textContent).toContain('ago');
        });
    });
});

const { default: dataManagerMock } = await import('../../core/data-manager.js');

describe('guild buffs in skilling metrics', () => {
    const EFFICIENCY_SHRINE = {
        hrid: '/guild_buffs/force_skilling',
        isCombat: false,
        buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.02, flatBoostLevelBonus: 0.02 }],
    };

    beforeEach(() => {
        shrines.detailMap = { '/guild_buffs/force_skilling': EFFICIENCY_SHRINE };
        shrines.owned = { '/guild_buffs/force_skilling': 2 };
        dataManagerMock.characterData = {
            guildActionTypeBuffsMap: {
                '/action_types/milking': [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.04, ratioBoost: 0 }],
            },
        };
    });

    afterEach(() => {
        dataManagerMock.characterData = null;
    });

    test('the character’s live guild buffs are used when no levels are being explored', () => {
        const metrics = labyrinthClearRate.getSkillingMetricsFromOverrides('milking', '/action_types/milking', {});
        expect(metrics.efficiencyBonus).toBeCloseTo(0.04, 10);
    });

    test('a level the character already owns changes nothing — the server’s own numbers stand', () => {
        const metrics = labyrinthClearRate.getSkillingMetricsFromOverrides('milking', '/action_types/milking', {
            guildShrineLevels: { '/guild_buffs/force_skilling': 2 },
        });
        expect(metrics.efficiencyBonus).toBeCloseTo(0.04, 10);
    });

    test('a different level rebuilds that shrine, replacing rather than stacking', () => {
        const metrics = labyrinthClearRate.getSkillingMetricsFromOverrides('milking', '/action_types/milking', {
            guildShrineLevels: { '/guild_buffs/force_skilling': 3 },
        });
        // 0.02 × 3, in place of the 0.04 the server sent for level 2
        expect(metrics.efficiencyBonus).toBeCloseTo(0.06, 10);
    });

    test('a combat shrine is never applied to a skilling room', () => {
        shrines.detailMap['/guild_buffs/force_combat'] = {
            hrid: '/guild_buffs/force_combat',
            isCombat: true,
            buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 5, flatBoostLevelBonus: 5 }],
        };
        const metrics = labyrinthClearRate.getSkillingMetricsFromOverrides('milking', '/action_types/milking', {
            guildShrineLevels: { '/guild_buffs/force_combat': 9 },
        });
        expect(metrics.efficiencyBonus).toBeCloseTo(0.04, 10);
    });
});

describe('equipment experience reaches a labyrinth room', () => {
    beforeEach(() => {
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        gear.snapshots[3] = {
            equipment: [
                { itemHrid: '/items/philosophers_necklace', itemLocationHrid: '/item_locations/neck' },
                { itemHrid: '/items/celestial_shears', itemLocationHrid: '/item_locations/milking_tool' },
            ],
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/philosophers_necklace': {
                    equipmentDetail: { noncombatStats: { skillingExperience: 0.1 } },
                },
                '/items/celestial_shears': {
                    equipmentDetail: { noncombatStats: { milkingExperience: 0.05, milkingSpeed: 0.2 } },
                },
            },
            enhancementLevelTotalBonusMultiplierTable: {},
        });
    });

    afterEach(() => {
        dataManagerMock.getInitClientData.mockReturnValue(null);
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
    });

    test('the skill charm is its own Action Experience buff, Wisdom keeps only the universal', () => {
        const buffs = labyrinthClearRate.getLoadoutEquipmentBuffs(3, 'milking');
        expect(buffs.find((b) => b.typeHrid === '/buff_types/wisdom').flatBoost).toBeCloseTo(0.1, 10);
        expect(buffs.find((b) => b.typeHrid === '/buff_types/action_experience').ratioBoost).toBeCloseTo(0.05, 10);
    });

    test('applyBuff routes both to the metrics, so xpPerRoom sees them', () => {
        const metrics = { experienceBonus: 0, actionExperienceBonus: 0 };
        for (const buff of labyrinthClearRate.getLoadoutEquipmentBuffs(3, 'milking')) {
            labyrinthClearRate.applyBuff(
                metrics,
                buff.typeHrid,
                (buff.flatBoost || 0) + (buff.ratioBoost || 0),
                '/buff_types/milking_level',
                '/buff_types/milking_success',
                'milking'
            );
        }
        expect(metrics.experienceBonus).toBeCloseTo(0.1, 10);
        expect(metrics.actionExperienceBonus).toBeCloseTo(0.05, 10);
    });

    // Rooms measured on the test server (issue #1247): XP = level x 50 x (1 + Wisdom) x (1 + Action Experience),
    // Wisdom = community 0.295 + house 0.008 + labyrinth action type 0.0735, Action Experience = the loadout's
    // `<skill>Experience` stat. The additive form read each of these 1% to 7% low.
    test.each([
        ['cheesesmithing', 44, 0.0516, 3184.56],
        ['alchemy', 44, 0.34771, 4081.27],
        ['alchemy', 37, 0.34771, 3431.977],
        ['cooking', 33, 0.0516, 2388.42],
        ['alchemy', 24, 0.34771, 2226.147],
    ])('a %s room of level %i pays the measured experience', (skillId, roomLevel, actionExperience, real) => {
        const metrics = labyrinthClearRate.getSkillingMetricsFromOverrides(skillId, `/action_types/${skillId}`, {
            equipmentBuffs: [{ typeHrid: '/buff_types/action_experience', flatBoost: 0, ratioBoost: actionExperience }],
            communityBuffs: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.295, ratioBoost: 0 }],
            houseBuffs: [
                { typeHrid: '/buff_types/wisdom', flatBoost: 0.008, ratioBoost: 0 },
                { typeHrid: '/buff_types/wisdom', flatBoost: 0.0735, ratioBoost: 0 },
            ],
        });
        const result = labyrinthClearRate.computeSkillingClearWithParams(metrics, 100, roomLevel);
        expect(result.xpPerRoom).toBeCloseTo(real, 1);
    });

    test("the loadout's own talismans add to its speed, experience and gathering, and nothing else does", async () => {
        const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
        gear.snapshots[3].equipmentMap = attachTalismanBonuses(new Map(), {
            noncombat: { milkingSpeed: 0.05661, skillingExperience: 0.0126, gatheringQuantity: 0.03 },
            buffs: {},
            combat: {},
        });
        const buffs = labyrinthClearRate.getLoadoutEquipmentBuffs(3, 'milking');
        expect(buffs.find((b) => b.typeHrid === '/buff_types/action_speed').flatBoost).toBeCloseTo(0.2 + 0.05661, 10);
        expect(buffs.find((b) => b.typeHrid === '/buff_types/wisdom').flatBoost).toBeCloseTo(0.1 + 0.0126, 10);
        expect(buffs.find((b) => b.typeHrid === '/buff_types/gathering').flatBoost).toBeCloseTo(0.03, 10);
    });

    test('a loadout whose Map carries no talismans reads gear alone', () => {
        const buffs = labyrinthClearRate.getLoadoutEquipmentBuffs(3, 'milking');
        expect(buffs.find((b) => b.typeHrid === '/buff_types/action_speed').flatBoost).toBeCloseTo(0.2, 10);
    });

    test('gear with no experience stat emits no wisdom buff at all', () => {
        gear.snapshots[3] = {
            equipment: [{ itemHrid: '/items/celestial_shears', itemLocationHrid: '/item_locations/milking_tool' }],
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/celestial_shears': { equipmentDetail: { noncombatStats: { milkingSpeed: 0.2 } } },
            },
            enhancementLevelTotalBonusMultiplierTable: {},
        });
        const buffs = labyrinthClearRate.getLoadoutEquipmentBuffs(3, 'milking');
        expect(buffs.some((b) => b.typeHrid === '/buff_types/wisdom')).toBe(false);
    });
});

describe('a skilling room falls back to worn gear when the loadout cannot supply it', () => {
    const SPEED = (amount) => [{ typeHrid: '/buff_types/action_speed', flatBoost: amount, ratioBoost: 0 }];

    beforeEach(() => {
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        worn.map.clear();
        worn.map.set('/item_locations/milking_tool', {
            itemHrid: '/items/celestial_shears',
            itemLocationHrid: '/item_locations/milking_tool',
            enhancementLevel: 0,
        });
        dataManagerMock.characterData = {
            characterSetting: { labyrinthLoadoutMilking: 3 },
            equipmentActionTypeBuffsMap: { '/action_types/milking': SPEED(0.5) },
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/philosophers_necklace': { equipmentDetail: { noncombatStats: { milkingSpeed: 0.1 } } },
                '/items/celestial_shears': { equipmentDetail: { noncombatStats: { milkingSpeed: 0.2 } } },
            },
            enhancementLevelTotalBonusMultiplierTable: {},
        });
    });

    afterEach(() => {
        dataManagerMock.characterData = null;
        dataManagerMock.getInitClientData.mockReturnValue(null);
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        worn.map.clear();
    });

    test('a deleted loadout scores the worn gear, as an unassigned room does', () => {
        // loadout 3 is assigned in characterSetting but has no snapshot
        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');
        expect(metrics.actionSpeedBonus).toBeCloseTo(0.5, 10);
    });

    test('a loadout with no equipment scores the worn gear', () => {
        gear.snapshots[3] = { equipment: [] };
        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');
        expect(metrics.actionSpeedBonus).toBeCloseTo(0.5, 10);
    });

    test('a loadout without the skill tool slot keeps its gear and borrows the worn tool', () => {
        gear.snapshots[3] = {
            equipment: [{ itemHrid: '/items/philosophers_necklace', itemLocationHrid: '/item_locations/neck' }],
        };
        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');
        // 0.1 from the loadout's necklace + 0.2 from the worn shears
        expect(metrics.actionSpeedBonus).toBeCloseTo(0.3, 10);
    });

    test('a loadout that has the tool slot does not also add the worn tool', () => {
        gear.snapshots[3] = {
            equipment: [{ itemHrid: '/items/philosophers_necklace', itemLocationHrid: '/item_locations/milking_tool' }],
        };
        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');
        expect(metrics.actionSpeedBonus).toBeCloseTo(0.1, 10);
    });

    test('a tile signature moves when the worn tool changes', () => {
        gear.snapshots[3] = {
            equipment: [{ itemHrid: '/items/philosophers_necklace', itemLocationHrid: '/item_locations/neck' }],
        };
        const read = () => labyrinthClearRate._tileInputsReader()({ skillHrid: '/skills/milking' }, 10);
        const before = read();
        worn.map.set('/item_locations/milking_tool', {
            itemHrid: '/items/philosophers_necklace',
            itemLocationHrid: '/item_locations/milking_tool',
            enhancementLevel: 0,
        });
        expect(read()).not.toBe(before);
    });
});

describe('the community buffs the server is running reach a labyrinth room', () => {
    // The map the metrics used to read is written once, from the login payload,
    // and never again — while `characterData.communityBuffs`, which is what
    // `getCommunityBuffLevel` reads, is replaced on every donation. So the two
    // are set to *different* levels here: only a reading off the live one can
    // tell them apart.
    beforeEach(() => {
        community.levels = {};
        dataManagerMock.characterData = {
            communityActionTypeBuffsMap: {
                '/action_types/milking': [{ typeHrid: '/buff_types/gathering', flatBoost: 999, ratioBoost: 0 }],
            },
        };
    });

    afterEach(() => {
        community.levels = {};
        dataManagerMock.characterData = null;
        dataManagerMock.getInitClientData.mockReturnValue(null);
    });

    test('a skilling room is scored on the live level, not the one frozen at login', () => {
        community.levels['/community_buff_types/gathering_quantity'] = 5;

        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');

        // Gathering Quantity Lv5 is 0.2 + 4 × 0.005 = 0.22, and the stale map's
        // absurd 999 is nowhere in it
        expect(metrics.gatheringBonus).toBeCloseTo(0.22, 10);
    });

    test('a buff that is not running adds nothing', () => {
        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');
        expect(metrics.gatheringBonus).toBe(0);
    });

    test('the Experience buff lands on the experience bonus a room’s award is raised by', () => {
        community.levels['/community_buff_types/experience'] = 1;

        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');

        expect(metrics.experienceBonus).toBeCloseTo(0.2, 10);
    });

    test('only the tea crate’s wisdom reaches a skilling room, not the coffee crate’s', () => {
        // Measured on the test server: a level-39 room with expert tea and expert
        // coffee crates (0.15 wisdom each) paid 4481.88 = 39 x 50 x 2.2984, where
        // counting both crates predicted 4774.38 = 39 x 50 x 2.4484
        dataManagerMock.characterData = {
            labyrinth: {
                isActive: true,
                teaCrateItemHrid: '/items/expert_tea_crate',
                coffeeCrateItemHrid: '/items/expert_coffee_crate',
                foodCrateItemHrid: '/items/expert_food_crate',
            },
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            labyrinthCrateDetailMap: {
                '/items/expert_tea_crate': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.15, ratioBoost: 0 }],
                '/items/expert_coffee_crate': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.15, ratioBoost: 0 }],
                '/items/expert_food_crate': [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.2, ratioBoost: 0 }],
            },
        });

        const metrics = labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking');

        expect(metrics.experienceBonus).toBeCloseTo(0.15, 10);
        expect(metrics.efficiencyBonus).toBe(0);
    });

    test('every crate reader uses the open run’s crates, and the picked ones once it has ended', () => {
        const characterData = (isActive) => ({
            labyrinth: {
                isActive,
                teaCrateItemHrid: '/items/expert_tea_crate',
                coffeeCrateItemHrid: '/items/expert_coffee_crate',
                foodCrateItemHrid: '/items/expert_food_crate',
            },
            characterSetting: {
                labyrinthTeaCrateHrid: '/items/basic_tea_crate',
                labyrinthCoffeeCrateHrid: '/items/basic_coffee_crate',
                labyrinthFoodCrateHrid: '/items/basic_food_crate',
            },
        });
        const crate = (hrid) => [{ typeHrid: `/buff_types/${hrid}`, flatBoost: 1, ratioBoost: 0 }];
        dataManagerMock.getInitClientData.mockReturnValue({
            labyrinthCrateDetailMap: Object.fromEntries(
                ['basic', 'expert'].flatMap((tier) =>
                    ['tea', 'coffee', 'food'].map((kind) => [`/items/${tier}_${kind}_crate`, crate(`${tier}_${kind}`)])
                )
            ),
        });
        const read = () => ({
            skilling: labyrinthClearRate.getCrateBuffs().map((buff) => buff.typeHrid),
            level: labyrinthClearRate.getTeaCrateBuffs().map((buff) => buff.typeHrid),
            combat: labyrinthClearRate.getCombatCrateBuffs().map((buff) => buff.typeHrid),
            sim: labyrinthClearRate.getCrateHrids(),
            tooltip: labyrinthClearRate._equippedCrateSummary(),
        });
        const expected = (tier, label) => ({
            skilling: [`/buff_types/${tier}_tea`],
            level: [`/buff_types/${tier}_tea`],
            combat: [`/buff_types/${tier}_coffee`, `/buff_types/${tier}_food`],
            sim: [`/items/${tier}_tea_crate`, `/items/${tier}_coffee_crate`, `/items/${tier}_food_crate`],
            tooltip: `${label} tea`,
        });

        dataManagerMock.characterData = characterData(true);
        expect(read()).toEqual(expected('expert', 'Expert'));
        dataManagerMock.characterData = characterData(false);
        expect(read()).toEqual(expected('basic', 'Basic'));
    });

    test('the skilling recommendation tooltip names the tea crate only', () => {
        dataManagerMock.characterData = {
            labyrinth: {
                isActive: true,
                teaCrateItemHrid: '/items/expert_tea_crate',
                coffeeCrateItemHrid: '/items/expert_coffee_crate',
                foodCrateItemHrid: '/items/basic_food_crate',
            },
        };
        expect(labyrinthClearRate._equippedCrateSummary()).toBe('Expert tea');
    });

    test('and a fight’s award is raised by the same buff, which it used to ignore', () => {
        community.levels['/community_buff_types/experience'] = 11;

        // 0.2 + 10 × 0.005
        expect(labyrinthClearRate.getCombatExperienceBonus()).toBeCloseTo(0.25, 10);
    });

    test('a simulated crate set counts coffee and food wisdom but not the tea crate’s', () => {
        dataManagerMock.getInitClientData.mockReturnValue({
            labyrinthCrateDetailMap: {
                '/items/expert_tea_crate': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.15, ratioBoost: 0 }],
                '/items/expert_coffee_crate': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.1, ratioBoost: 0 }],
            },
        });
        const crates = ['/items/expert_tea_crate', '/items/expert_coffee_crate'];
        expect(labyrinthClearRate.getCombatExperienceBonus(crates)).toBeCloseTo(0.1, 10);
    });

    test('a quoted XP/hr counts the simulated community level, not the live one', () => {
        community.levels['/community_buff_types/experience'] = 1;
        const live = labyrinthClearRate.estimateCombatXpPerHour(100, 30, 1, []);
        const simulated = labyrinthClearRate.estimateCombatXpPerHour(100, 30, 1, [], 11);
        // 0.2 live, 0.25 at level 11
        expect(simulated / live).toBeCloseTo(1.25 / 1.2, 6);
    });

    test('the game’s own numbers win over the fallbacks when they have loaded', () => {
        community.levels['/community_buff_types/experience'] = 3;
        dataManagerMock.getInitClientData.mockReturnValue({
            communityBuffTypeDetailMap: {
                '/community_buff_types/experience': { buff: { flatBoost: 0.5, flatBoostLevelBonus: 0.1 } },
            },
        });

        expect(labyrinthClearRate.getCombatExperienceBonus()).toBeCloseTo(0.7, 10);
    });

    test('a simulated context counts its own crates and community level, not the live ones', () => {
        community.levels['/community_buff_types/experience'] = 0;
        dataManagerMock.getInitClientData.mockReturnValue({
            labyrinthCrateDetailMap: {
                '/items/wisdom_crate': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.1, ratioBoost: 0.05 }],
                '/items/other_crate': [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.3 }],
            },
        });
        expect(labyrinthClearRate.getCombatExperienceBonus(['/items/wisdom_crate', '/items/other_crate'])).toBeCloseTo(
            0.15,
            10
        );
        expect(labyrinthClearRate.getCombatExperienceBonus([])).toBe(0);
        // 0.2 + 10 × 0.005 for a simulated level 11 while the live level is 0
        expect(labyrinthClearRate.getCombatExperienceBonus([], 11)).toBeCloseTo(0.25, 10);
        // An imported build's Experience upgrade, 12 levels at 1% each
        expect(labyrinthClearRate.getCombatExperienceBonus([], null, 12)).toBeCloseTo(0.12, 10);
    });

    test('a fight with no buff running is still only its labyrinth upgrade', () => {
        expect(labyrinthClearRate.getCombatExperienceBonus()).toBe(0);
    });
});

describe('the Moo Pass reaches an edited loadout the way it reaches a live one', () => {
    afterEach(() => {
        dataManagerMock.characterData = null;
    });

    test('its wisdom is scored even though nothing in the overrides carries it', () => {
        dataManagerMock.characterData = {
            mooPassActionTypeBuffsMap: {
                '/action_types/milking': [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.05, ratioBoost: 0 }],
            },
        };

        const metrics = labyrinthClearRate.getSkillingMetricsFromOverrides('milking', '/action_types/milking', {});

        expect(metrics.experienceBonus).toBeCloseTo(0.05, 10);
    });
});

describe('enhancing rooms report what they pay', () => {
    const metrics = {
        skillLevelBonus: 0,
        efficiencyBonus: 0,
        actionSpeedBonus: 0,
        successBonus: 0,
        doubleProgressBonus: 0,
        experienceBonus: 0,
    };

    test('xpPerRoom follows the same level × 50 award every other room type uses', () => {
        const result = labyrinthClearRate.computeEnhancingClearWithParams({ ...metrics }, 200, 100);
        expect(result.xpPerRoom).toBeCloseTo(100 * 50, 6);
    });

    test('wisdom raises it', () => {
        const result = labyrinthClearRate.computeEnhancingClearWithParams(
            { ...metrics, experienceBonus: 0.2 },
            200,
            100
        );
        expect(result.xpPerRoom).toBeCloseTo(100 * 50 * 1.2, 6);
    });

    test('a room that clears reports an hourly rate too, so it can be ranked', () => {
        const result = labyrinthClearRate.computeEnhancingClearWithParams({ ...metrics }, 200, 100);
        expect(result.clearChance).toBeGreaterThan(0);
        expect(result.xpPerHour).toBeGreaterThan(0);
    });
});

describe('official labyrinth skilling formulas', () => {
    const metrics = (over = {}) => ({
        skillLevelBonus: 0,
        efficiencyBonus: 0,
        actionSpeedBonus: 0,
        successBonus: 0,
        doubleProgressBonus: 0,
        gatheringBonus: 0,
        experienceBonus: 0,
        ...over,
    });

    const clear = (over, baseLevel, roomLevel) =>
        labyrinthClearRate.computeSkillingClearWithParams(metrics(over), baseLevel, roomLevel);

    describe('SkillingSuccessRate = MAX(5%, 0.70 × (1 + LevelBonus + Buffs))', () => {
        test('at the room level it is the flat 70%', () => {
            expect(clear({}, 100, 100).successChance).toBeCloseTo(0.7, 10);
        });

        test('every level above the room is worth +0.5%, not +1%', () => {
            // 20 over: 0.70 × (1 + 20 × 0.005) = 0.77
            expect(clear({}, 120, 100).successChance).toBeCloseTo(0.77, 10);
        });

        test('every level below the room costs −1%, twice what a level above pays', () => {
            // 20 under: 0.70 × (1 − 20 × 0.01) = 0.56
            expect(clear({}, 80, 100).successChance).toBeCloseTo(0.56, 10);
        });

        test('buffs add inside the bracket alongside the level bonus', () => {
            // 0.70 × (1 + 20 × 0.005 + 0.4) = 1.05 → capped at 100%
            expect(clear({ successBonus: 0.4 }, 120, 100).successChance).toBeCloseTo(1, 10);
            // 0.70 × (1 − 20 × 0.01 + 0.25) = 0.735
            expect(clear({ successBonus: 0.25 }, 80, 100).successChance).toBeCloseTo(0.735, 10);
        });

        test('the 5% floor holds however far under the room you are', () => {
            // 0.70 × (1 − 200 × 0.01) = −0.70, which is not what the game does
            expect(clear({}, 1, 201).successChance).toBeCloseTo(0.05, 10);
            expect(clear({}, 50, 500).successChance).toBeCloseTo(0.05, 10);
        });

        test('a level bonus that lands just above the floor is not raised to it', () => {
            // 0.70 × (1 − 92 × 0.01) = 0.056, above the 5% floor and left alone
            expect(clear({}, 8, 100).successChance).toBeCloseTo(0.056, 10);
        });
    });

    describe('WorkPower = EffectiveLevel × (1 + Efficiency)', () => {
        test('efficiency multiplies the effective level, and progress is its floor', () => {
            const result = clear({ efficiencyBonus: 0.37 }, 100, 80);
            expect(result.workPower).toBeCloseTo(137, 10);
            expect(result.progressPerSuccess).toBe(137);
        });

        test('a level buff feeds effective level, so it lands inside the product', () => {
            const result = clear({ skillLevelBonus: 15, efficiencyBonus: 0.1 }, 100, 80);
            expect(result.effectiveLevel).toBe(115);
            expect(result.workPower).toBeCloseTo(126.5, 10);
            // Progress per success is whole, so 126.5 spends as 126
            expect(result.progressPerSuccess).toBe(126);
        });

        test('the room asks for RoomLevel × 10 progress', () => {
            expect(clear({}, 100, 80).targetProgress).toBe(800);
        });
    });

    describe('DoubleProgress = Crate + Gathering + Upgrade', () => {
        const applyGathering = (skillId) => {
            const m = { doubleProgressBonus: 0, gatheringBonus: 0, experienceBonus: 0, successBonus: 0 };
            labyrinthClearRate.applyBuff(
                m,
                '/buff_types/gathering',
                0.15,
                `/buff_types/${skillId}_level`,
                `/buff_types/${skillId}_success`,
                skillId
            );
            return m;
        };

        test('the gathering buff counts in the three gathering skills', () => {
            for (const skillId of ['milking', 'foraging', 'woodcutting']) {
                expect(applyGathering(skillId).gatheringBonus).toBeCloseTo(0.15, 10);
            }
        });

        test('it does not count anywhere else — cheesesmithing has no gathering quantity', () => {
            for (const skillId of ['cheesesmithing', 'cooking', 'brewing', 'tailoring']) {
                expect(applyGathering(skillId).gatheringBonus).toBe(0);
            }
        });

        test('the crate and upgrade terms add to the gathering one', () => {
            expect(clear({ doubleProgressBonus: 0.2, gatheringBonus: 0.15 }, 100, 80).doubleChance).toBeCloseTo(
                0.35,
                10
            );
        });
    });

    describe('Experience = RoomLevel × 50', () => {
        test('a skilling room pays its own level, not the character’s', () => {
            expect(clear({}, 250, 80).xpPerRoom).toBeCloseTo(4000, 6);
        });

        test('an enhancing room uses the identical formula', () => {
            const enhancing = labyrinthClearRate.computeEnhancingClearWithParams(metrics(), 250, 80);
            expect(enhancing.xpPerRoom).toBeCloseTo(4000, 6);
        });
    });
});

describe('expected token and box rows', () => {
    /** Collect the rows appendExpectedRows produces */
    function rows(result) {
        const collected = [];
        labyrinthClearRate.appendExpectedRows((label, value, title) => collected.push({ label, value, title }), result);
        return collected;
    }

    afterEach(() => {
        labyrinthClearRate.currentFloor = 0;
    });

    test('a challenge room you always clear is worth the full drop rate', () => {
        labyrinthClearRate.currentFloor = 4;
        const [token, box] = rows({ type: 'combat', clearChance: 1 });
        expect(token.value).toBe('0.20');
        expect(box.value).toBe('0.04');
        expect(box.label).toBe('Combat Box Expected');
    });

    test('a room you clear a quarter of the time is worth a quarter of it', () => {
        labyrinthClearRate.currentFloor = 4;
        const [token, box] = rows({ type: 'skilling', clearChance: 0.25 });
        expect(token.value).toBe('0.05');
        expect(box.value).toBe('0.01');
        expect(box.label).toBe('Skilling Box Expected');
    });

    test('the rates cite the official rule, and the weighting is explained', () => {
        labyrinthClearRate.currentFloor = 4;
        const [token] = rows({ type: 'combat', clearChance: 0.5 });
        expect(token.title).toContain('MIN(Floor × 5%, 50%)');
        expect(token.title).toContain('50% clear chance');
    });

    test('a caller with no clear chance gets the unweighted rate rather than nothing', () => {
        labyrinthClearRate.currentFloor = 4;
        const [token] = rows('combat');
        expect(token.value).toBe('0.20');
    });

    test('a treasure room pays its whole table — no clear is asked of you', () => {
        labyrinthClearRate.currentFloor = 6;
        const [token, skilling, combat] = rows({ type: 'treasure', clearChance: 0.25 });
        expect(token.value).toBe('6.00');
        expect(skilling.label).toBe('Skilling Box Expected');
        expect(skilling.value).toBe('0.30');
        expect(combat.label).toBe('Combat Box Expected');
        expect(combat.value).toBe('0.30');
    });

    test('the floor exit pays tokens, both boxes and a refinement chest', () => {
        labyrinthClearRate.currentFloor = 8;
        const [token, skilling, combat, chest] = rows({ type: 'exit' });
        expect(token.value).toBe('40.00');
        expect(skilling.value).toBe('2.50');
        expect(combat.value).toBe('2.50');
        expect(chest.label).toBe('Refinement Chest Expected');
        expect(chest.value).toBe('2.00');
    });

    test('with the Explorer patch in the game data the exit pays bonus tokens and the new chest count', () => {
        dataManagerMock.getInitClientData.mockReturnValue({ itemDetailMap: { '/items/explorers_compass': {} } });
        onTestFinished(() => dataManagerMock.getInitClientData.mockReturnValue(null));
        labyrinthClearRate.currentFloor = 8;
        const [token, , , chest] = rows({ type: 'exit' });
        expect(token.value).toBe('70.00');
        expect(chest.label).toBe('Refinement Chest Expected');
        expect(chest.value).toBe('1.40');
        expect(chest.title).toContain('1 + (Floor − 6) / 5 Refinement Chests');
    });

    test('with the rune patch in the game data the floor 8 exit shows a Purity Rune row', () => {
        dataManagerMock.getInitClientData.mockReturnValue({
            itemDetailMap: { '/items/purity_rune': {} },
            openableLootDropMap: { '/items/labyrinth_refinement_chest': [] },
        });
        onTestFinished(() => dataManagerMock.getInitClientData.mockReturnValue(null));
        labyrinthClearRate.currentFloor = 8;
        const exit = rows({ type: 'exit' }).find((row) => row.label === 'Purity Rune Expected');
        expect(exit.value).toBe('0.02');
        expect(exit.title).toContain('Purity Runes');
        labyrinthClearRate.currentFloor = 7;
        expect(rows({ type: 'exit' }).some((row) => row.label === 'Purity Rune Expected')).toBe(false);
        labyrinthClearRate.currentFloor = 12;
        expect(rows({ type: 'treasure' }).some((row) => row.label === 'Purity Rune Expected')).toBe(false);
    });

    test('without the rune patch the exit shows no Purity Rune row', () => {
        labyrinthClearRate.currentFloor = 12;
        expect(rows({ type: 'exit' }).some((row) => row.label === 'Purity Rune Expected')).toBe(false);
    });

    test('floor 0 has no rewards to expect', () => {
        labyrinthClearRate.currentFloor = 0;
        expect(rows({ type: 'combat', clearChance: 1 })).toHaveLength(0);
    });
});

describe('effective combat level', () => {
    const skillList = (over = {}) => {
        const levels = { stamina: 100, intelligence: 100, attack: 100, defense: 100, melee: 100, ...over };
        return Object.entries(levels).map(([name, level]) => ({ skillHrid: `/skills/${name}`, level }));
    };

    beforeEach(() => {
        dataManagerMock.getSkills.mockReturnValue(skillList());
        dataManagerMock.characterData = null;
        dataManagerMock.getInitClientData.mockReturnValue(null);
    });

    afterEach(() => {
        dataManagerMock.getSkills.mockReturnValue([]);
        dataManagerMock.getInitClientData.mockReturnValue(null);
        dataManagerMock.characterData = null;
    });

    test('falls back to the game’s own formula rather than a hardcoded 100', () => {
        // 0.1 × (100 × 5) + 0.5 × 100 = 100 for this build; make it not-100 so
        // a surviving constant would be visible
        dataManagerMock.getSkills.mockReturnValue(skillList({ melee: 60, attack: 60, defense: 60 }));
        // 0.1 × (100 + 100 + 60 + 60 + 60) + 0.5 × 60 = 38 + 30 = 68
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel()).toBe(68);
    });

    test('the server’s figure wins when it is there', () => {
        dataManagerMock.characterData = { combatUnit: { combatDetails: { combatLevel: 137.4 } } };
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel()).toBe(137);
    });

    test('no character data at all gives null, not an invented level', () => {
        dataManagerMock.getSkills.mockReturnValue([]);
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel()).toBeNull();
    });

    test('a crate’s per-skill levels are weighted by the formula, not averaged', () => {
        dataManagerMock.characterData = {
            labyrinth: { isActive: true, coffeeCrateItemHrid: '/items/crate' },
            combatUnit: { combatDetails: { combatLevel: 100 } },
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            labyrinthCrateDetailMap: {
                '/items/crate': [
                    { typeHrid: '/buff_types/melee_level', flatBoost: 10, ratioBoost: 0 },
                    { typeHrid: '/buff_types/stamina_level', flatBoost: 10, ratioBoost: 0 },
                ],
            },
        });
        // Melee carries the doubled term (0.6 each) and stamina only the flat
        // one (0.1 each): 6 + 1 = 7. Averaging the two +10s gave 10.
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel()).toBeCloseTo(107, 6);
        // A build handed over is read instead of the live character, with its own crates
        const level60 = Object.fromEntries(
            ['stamina', 'intelligence', 'attack', 'defense', 'melee', 'ranged', 'magic'].map((k) => [`${k}Level`, 60])
        );
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel(level60)).toBe(60);
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel(level60, ['/items/crate'])).toBeCloseTo(67, 6);
    });

    test('a direct combat_level buff still moves it one-for-one', () => {
        dataManagerMock.characterData = {
            labyrinth: { isActive: true, coffeeCrateItemHrid: '/items/crate' },
            combatUnit: { combatDetails: { combatLevel: 100 } },
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            labyrinthCrateDetailMap: {
                '/items/crate': [{ typeHrid: '/buff_types/combat_level', flatBoost: 5, ratioBoost: 0 }],
            },
        });
        expect(labyrinthClearRate.getPlayerEffectiveCombatLevel()).toBeCloseTo(105, 6);
    });
});

describe('the recommend panel’s target win %', () => {
    beforeEach(() => {
        settings.map.clear();
        document.body.innerHTML = '';
    });

    afterEach(() => {
        document.body.innerHTML = '';
        settings.map.clear();
    });

    test('reading it writes it back, so it survives a reload like the path panel’s does', () => {
        document.body.innerHTML = '<input id="mwi-recommend-target-rate" value="88">';
        expect(labyrinthClearRate.getRecommendTargetPct()).toBe(88);
        expect(settings.map.get('labyrinthRecommendTargetRate')).toBe(88);
    });

    test('an out-of-range entry is clamped in the field as well as in the answer', () => {
        document.body.innerHTML = '<input id="mwi-recommend-target-rate" value="480">';
        expect(labyrinthClearRate.getRecommendTargetPct()).toBe(100);
        expect(document.getElementById('mwi-recommend-target-rate').value).toBe('100');
    });

    test('an empty field falls back to the stored setting, not to a constant', () => {
        settings.map.set('labyrinthRecommendTargetRate', 55);
        document.body.innerHTML = '<input id="mwi-recommend-target-rate" value="">';
        expect(labyrinthClearRate.getRecommendTargetPct()).toBe(55);
    });

    test('with nothing stored at all it uses the schema default', () => {
        document.body.innerHTML = '';
        expect(labyrinthClearRate.getRecommendTargetPct()).toBe(70);
    });
});

describe('a recommend run keeps the combat cache', () => {
    beforeEach(() => {
        db.map.clear();
        settings.map.clear();
        document.body.innerHTML = '';
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate.recommendRunning = false;
    });

    afterEach(() => {
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        document.body.innerHTML = '';
    });

    test('sims read back off disk survive pressing Recommend', async () => {
        const key = 'imp:200:1:1pp:';
        labyrinthClearRate.combatCache.set(key, { clearChance: 0.8, expectedSeconds: 10, type: 'combat' });

        // No room cells in the document, so the run finds nothing to do — the
        // question is only what it destroys on the way in
        await labyrinthClearRate.runRecommendations();

        expect(labyrinthClearRate.combatCache.has(key)).toBe(true);
    });
});

describe('per-character fight outcomes', () => {
    /** Everything the record holds for a room, whichever rules it was under */
    const counted = (hrid, level) => labyrinthClearRate._outcomes[`${hrid}@${level}`] ?? null;

    beforeEach(() => {
        db.map.clear();
        db.unavailable = false;
        db.hold = null;
        labyrinthClearRate.forgetOutcomes();
    });

    test('outcomes are written under this character’s key', async () => {
        labyrinthClearRate._outcomes = { '/monsters/imp:200': { wins: 3, fights: 4 } };
        await labyrinthClearRate.saveOutcomes();

        expect(db.map.has('settings:labyrinthFightOutcomes_me')).toBe(true);
        expect(db.map.has('settings:labyrinthFightOutcomes')).toBe(false);
    });

    test('a load reads only this character’s record', async () => {
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { mine: { wins: 1, fights: 1 } },
        });
        db.map.set('settings:labyrinthFightOutcomes_other', {
            version: 2,
            totals: { theirs: { wins: 9, fights: 9 } },
        });

        await labyrinthClearRate.loadOutcomes();

        expect(labyrinthClearRate._outcomes).toEqual({ mine: { wins: 1, fights: 1 } });
    });

    test('a sync pull brings the other device totals in and keeps what this one counted', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { mine: { attempts: 1, clears: 1 } },
        });
        await labyrinthClearRate.loadOutcomes();
        labyrinthClearRate._outcomes = {
            ...labyrinthClearRate._outcomes,
            fresh: { attempts: 2, clears: 1, updatedAt: Date.now() },
        };

        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { mine: { attempts: 1, clears: 1 }, theirs: { attempts: 5, clears: 1 } },
        });
        announceSyncPullApplied({ settings: ['labyrinthFightOutcomes_me'] });
        await vi.waitFor(() =>
            expect(Object.keys(labyrinthClearRate._outcomes).sort()).toEqual(['fresh', 'mine', 'theirs'])
        );
    });

    test('listeners are told when a pull changed the totals, and not when it did not', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        const { onOutcomesChanged } = await import('./labyrinth-outcomes.js');
        db.map.set('settings:labyrinthFightOutcomes_me', { version: 2, totals: { mine: { attempts: 1, clears: 1 } } });
        await labyrinthClearRate.loadOutcomes();
        const heard = vi.fn();
        const off = onOutcomesChanged(heard);

        announceSyncPullApplied({ settings: ['labyrinthFightOutcomes_me'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(heard).not.toHaveBeenCalled();

        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { mine: { attempts: 1, clears: 1 }, theirs: { attempts: 5, clears: 1 } },
        });
        announceSyncPullApplied({ settings: ['labyrinthFightOutcomes_me'] });
        await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
        off();
    });

    test('a pull before the first load, or after a character switch, is left to the load', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { theirs: { attempts: 5, clears: 1 } },
        });
        announceSyncPullApplied({ settings: ['labyrinthFightOutcomes_me'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(labyrinthClearRate._outcomes).toEqual({});
    });

    test('a legacy global record is discarded rather than inherited', async () => {
        // A win rate is a measurement of one character's power against a room.
        // Handing it to another character would poison every verdict from there
        // on, so the pre-scoping value is dropped and counting starts again.
        db.map.set('settings:labyrinthFightOutcomes', {
            version: 2,
            totals: { '/monsters/imp:200': { wins: 40, fights: 40 } },
        });

        await labyrinthClearRate.loadOutcomes();

        expect(labyrinthClearRate._outcomes).toEqual({});
        expect(db.map.has('settings:labyrinthFightOutcomes')).toBe(false);
        expect(db.map.has('settings:labyrinthFightOutcomes_me')).toBe(false);
    });

    test('a load that cannot read storage keeps the totals in memory and retries later', async () => {
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { theirs: { attempts: 5, clears: 1 } },
        });
        labyrinthClearRate._outcomes = { mine: { attempts: 1, clears: 1 } };
        db.unavailable = true;

        await labyrinthClearRate.loadOutcomes();

        expect(labyrinthClearRate._outcomes).toEqual({ mine: { attempts: 1, clears: 1 } });
        expect(labyrinthClearRate._outcomesLoaded).toBe(false);

        db.unavailable = false;
        await labyrinthClearRate.loadOutcomes();
        expect(Object.keys(labyrinthClearRate._outcomes).sort()).toEqual(['mine', 'theirs']);
        expect(labyrinthClearRate._outcomesLoaded).toBe(true);
    });

    test('a save while storage is unreadable is skipped and what is stored stays', async () => {
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { theirs: { attempts: 5, clears: 1 } },
        });
        labyrinthClearRate._outcomes = { mine: { attempts: 1, clears: 1 } };
        db.unavailable = true;

        expect(await labyrinthClearRate.saveOutcomes()).toBe(false);

        expect(db.map.get('settings:labyrinthFightOutcomes_me').totals).toEqual({ theirs: { attempts: 5, clears: 1 } });
        expect(labyrinthClearRate._outcomes).toEqual({ mine: { attempts: 1, clears: 1 } });
    });

    test('a save folds in rooms another tab stored, the fuller count of a shared room winning', async () => {
        await labyrinthClearRate.loadOutcomes();
        labyrinthClearRate._outcomes = { shared: { attempts: 2, clears: 1 }, mine: { attempts: 1, clears: 0 } };
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { shared: { attempts: 6, clears: 3 }, theirs: { attempts: 1, clears: 1 } },
        });

        await labyrinthClearRate.saveOutcomes();

        const written = db.map.get('settings:labyrinthFightOutcomes_me').totals;
        expect(written).toEqual({
            shared: { attempts: 6, clears: 3 },
            mine: { attempts: 1, clears: 0 },
            theirs: { attempts: 1, clears: 1 },
        });
        expect(labyrinthClearRate._outcomes).toEqual(written);
    });

    test('Forget the mark clears a stored baseline, and a later fold does not bring it back', async () => {
        await labyrinthClearRate.loadOutcomes();
        await labyrinthClearRate.markOutcomeBaseline();
        expect(db.map.get('settings:labyrinthFightOutcomes_me').baseline).not.toBe(null);

        await labyrinthClearRate.clearOutcomeBaseline();

        expect(labyrinthClearRate._baseline).toBe(null);
        expect(db.map.get('settings:labyrinthFightOutcomes_me').baseline ?? null).toBe(null);
        await labyrinthClearRate.saveOutcomes();
        expect(labyrinthClearRate._baseline).toBe(null);
    });

    test('a newer baseline another device marked survives this tab holding an older one', async () => {
        await labyrinthClearRate.loadOutcomes();
        labyrinthClearRate._baseline = { at: 1_000, totals: {} };
        // A sync pull stored the peer's later mark under the running page
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: {},
            seen: {},
            baseline: { at: 2_000, totals: {} },
        });

        await labyrinthClearRate.saveOutcomes();

        expect(db.map.get('settings:labyrinthFightOutcomes_me').baseline.at).toBe(2_000);
        expect(labyrinthClearRate._baseline.at).toBe(2_000);
    });

    test('once storage reads again the next save lands everything', async () => {
        db.unavailable = true;
        labyrinthClearRate._outcomes = { mine: { attempts: 1, clears: 0 } };
        await labyrinthClearRate.saveOutcomes();
        expect(db.map.has('settings:labyrinthFightOutcomes_me')).toBe(false);

        db.unavailable = false;
        labyrinthClearRate._outcomes.mine = { attempts: 2, clears: 1 };
        await labyrinthClearRate.saveOutcomes();

        expect(db.map.get('settings:labyrinthFightOutcomes_me').totals).toEqual({ mine: { attempts: 2, clears: 1 } });
    });

    test("a switch during the load keeps the departing character's room out of the arriving character's record", async () => {
        // A room finished on the market cow, still folding when the player
        // moves to the iron cow. `forgetOutcomes()` has emptied the totals for
        // the arriving character; the fold that resumes must not put the
        // departing character's room straight back into them.
        let release;
        db.hold = new Promise((resolve) => {
            release = resolve;
        });
        const recording = labyrinthClearRate.recordRoomResult({
            subjectHrid: '/monsters/imp',
            roomLevel: 200,
            kind: 'combat',
            actions: 10,
            successes: 6,
        });

        labyrinthClearRate.forgetOutcomes();
        db.hold = null;
        release();
        await recording;

        expect(labyrinthClearRate._outcomes).toEqual({});
        expect(db.map.has('settings:labyrinthFightOutcomes_me')).toBe(false);
    });

    test("a switch during the load keeps the departing character's floor out of the arriving character's totals", async () => {
        let release;
        db.hold = new Promise((resolve) => {
            release = resolve;
        });
        const recording = labyrinthClearRate.recordOutcomes({
            startedAt: 1,
            currentFloor: 3,
            roomData: [[{ monsterHrid: '/monsters/imp', recommendedLevel: 200, entryCount: 4, isCleared: true }]],
        });

        labyrinthClearRate.forgetOutcomes();
        db.hold = null;
        release();
        await recording;

        expect(labyrinthClearRate._outcomes).toEqual({});
        expect(labyrinthClearRate._outcomesSeen).toEqual({});
        expect(db.map.has('settings:labyrinthFightOutcomes_me')).toBe(false);
    });

    test('a lost room then shrouded is no win; a room won by torch still is', async () => {
        const grid = (imp, wark) => ({
            startedAt: '2026-11-02T00:09:55.006Z',
            currentFloor: 3,
            roomData: [[imp, wark]],
        });
        const imp = { monsterHrid: '/monsters/imp', recommendedLevel: 200, entryCount: 1, isCleared: false };
        const wark = { monsterHrid: '/monsters/wark', recommendedLevel: 200, entryCount: 0, isCleared: false };
        const cleared = { roomType: '', recommendedLevel: 0, entryCount: 0, isCleared: true };

        await labyrinthClearRate.recordOutcomes({ ...grid(imp, wark), torchCount: 40, shroudCount: 3 });
        await labyrinthClearRate.recordOutcomes({ ...grid(cleared, wark), torchCount: 40, shroudCount: 2 });
        const entered = { ...wark, entryCount: 1 };
        await labyrinthClearRate.recordOutcomes({ ...grid(cleared, entered), torchCount: 39, shroudCount: 2 });
        await labyrinthClearRate.recordOutcomes({ ...grid(cleared, cleared), torchCount: 39, shroudCount: 2 });

        expect(counted('/monsters/imp', 200)).toMatchObject({ attempts: 1, clears: 0 });
        expect(counted('/monsters/wark', 200)).toMatchObject({ attempts: 1, clears: 1 });
    });

    test('a room lost before a reload and shrouded in the first update after it is no win', async () => {
        const run = (room, shroudCount) => ({
            startedAt: '2026-11-02T00:09:55.006Z',
            currentFloor: 3,
            isActive: true,
            torchCount: 40,
            shroudCount,
            roomData: [[room]],
        });
        const lost = { monsterHrid: '/monsters/imp', recommendedLevel: 200, entryCount: 1 };
        const cleared = { roomType: '', recommendedLevel: 0, isCleared: true };
        await labyrinthClearRate.recordOutcomes(run(lost, 3));

        // The reload: memory goes, the login carries the run as it stands
        labyrinthClearRate.forgetOutcomes();
        dataManagerMock.characterData = { labyrinth: run(lost, 3) };
        onTestFinished(() => {
            // The mocked observer hands back no unsubscribe
            labyrinthClearRate.unregisterHandlers = [];
            labyrinthClearRate.disable();
            dataManagerMock.characterData = null;
        });
        labyrinthClearRate.initialize();
        await labyrinthClearRate.recordOutcomes(run(cleared, 2));

        expect(counted('/monsters/imp', 200)).toMatchObject({ attempts: 1, clears: 0 });
    });

    test('a room won by torch in the first update after a reload is still a win', async () => {
        const run = (room, torchCount) => ({
            startedAt: '2026-11-02T00:09:55.006Z',
            currentFloor: 3,
            isActive: true,
            torchCount,
            shroudCount: 3,
            roomData: [[room]],
        });
        const entered = { monsterHrid: '/monsters/imp', recommendedLevel: 200, entryCount: 1 };
        await labyrinthClearRate.recordOutcomes(run(entered, 40));

        labyrinthClearRate.forgetOutcomes();
        dataManagerMock.characterData = { labyrinth: run(entered, 40) };
        onTestFinished(() => {
            // The mocked observer hands back no unsubscribe
            labyrinthClearRate.unregisterHandlers = [];
            labyrinthClearRate.disable();
            dataManagerMock.characterData = null;
        });
        labyrinthClearRate.initialize();
        await labyrinthClearRate.recordOutcomes(run({ roomType: '', recommendedLevel: 0, isCleared: true }, 40));

        expect(counted('/monsters/imp', 200)).toMatchObject({ attempts: 1, clears: 1 });
    });

    test('a reset is the one overwrite: it drops what is stored', async () => {
        db.map.set('settings:labyrinthFightOutcomes_me', {
            version: 2,
            totals: { theirs: { attempts: 5, clears: 1 } },
        });

        await labyrinthClearRate.resetOutcomes();

        expect(db.map.get('settings:labyrinthFightOutcomes_me').totals).toEqual({});
    });

    test('a reset mid-floor does not count the fights before it again on the next update', async () => {
        const floor = (entryCount) => ({
            startedAt: '2026-11-02T00:09:55.006Z',
            currentFloor: 3,
            roomData: [[{ monsterHrid: '/monsters/imp', recommendedLevel: 200, entryCount, isCleared: false }]],
        });
        // Stepped by hand: a bucket stamped in the reset's own millisecond is dropped with the old ones
        vi.setSystemTime(new Date(5_000));
        await labyrinthClearRate.recordOutcomes(floor(3));
        expect(counted('/monsters/imp', 200)).toMatchObject({ attempts: 3 });

        vi.setSystemTime(new Date(6_000));
        await labyrinthClearRate.resetOutcomes();
        vi.setSystemTime(new Date(7_000));
        await labyrinthClearRate.recordOutcomes(floor(3));
        expect(counted('/monsters/imp', 200)).toBeNull();

        // A fight after the reset is counted, on its own
        await labyrinthClearRate.recordOutcomes(floor(4));
        expect(counted('/monsters/imp', 200)).toMatchObject({ attempts: 1, clears: 0 });
        vi.useRealTimers();
    });

    test('a stored document of an older version is dropped rather than merged', async () => {
        db.map.set('settings:labyrinthFightOutcomes_me', { version: 1, totals: { old: { attempts: 9, clears: 9 } } });
        labyrinthClearRate._outcomes = { mine: { attempts: 1, clears: 1 } };

        await labyrinthClearRate.saveOutcomes();

        expect(db.map.get('settings:labyrinthFightOutcomes_me').totals).toEqual({ mine: { attempts: 1, clears: 1 } });
    });

    test('the legacy combat sim cache is discarded too', async () => {
        db.map.set('labyrinth:labyrinthCombatSimCache', {
            version: 1,
            entries: [{ key: 'imp:200:1:1pp:', result: {}, computedAt: Date.now(), snapshotFingerprint: 'x' }],
        });
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate._combatCacheLoaded = false;

        await labyrinthClearRate._loadCombatCache();

        expect(labyrinthClearRate.combatCache.size).toBe(0);
        expect(db.map.has('labyrinth:labyrinthCombatSimCache')).toBe(false);
    });
});

/**
 * The one thing splitting the module into mixins newly makes possible to get
 * wrong: a method group that never reaches the prototype, or two groups that
 * both claim a name and silently overwrite one another. Neither shows up in an
 * arithmetic test — the call just lands on `undefined`, or on the wrong body.
 */
const { outcomeMethods } = await import('./labyrinth-outcomes.js');
const { simCacheMethods } = await import('./labyrinth-sim-cache.js');
const { recommendationMethods } = await import('./labyrinth-recommendation.js');

describe('the mixin groups reach the singleton intact', () => {
    test('every method each group exports is callable on the singleton', () => {
        const groups = { outcomes: outcomeMethods, simCache: simCacheMethods, recommendation: recommendationMethods };

        for (const [name, methods] of Object.entries(groups)) {
            const missing = Object.keys(methods).filter((key) => typeof labyrinthClearRate[key] !== 'function');
            expect(`${name}: ${missing.join(', ')}`).toBe(`${name}: `);
        }
    });

    test('no two groups claim the same method name', () => {
        const groups = [outcomeMethods, simCacheMethods, recommendationMethods];

        const seen = new Set();
        const clashes = [];
        for (const methods of groups) {
            for (const key of Object.keys(methods)) {
                if (seen.has(key)) clashes.push(key);
                seen.add(key);
            }
        }
        expect(clashes).toEqual([]);
    });

    test('the class body keeps its own methods — nothing was assigned over them', () => {
        // A group that grew a name the entry module already defines would win
        // the Object.assign and quietly replace the panel's own version
        const groupKeys = new Set([
            ...Object.keys(outcomeMethods),
            ...Object.keys(simCacheMethods),
            ...Object.keys(recommendationMethods),
        ]);
        for (const key of ['initialize', 'disable', 'injectOverlays', 'computeSkillingClear', 'buildResult']) {
            expect(typeof labyrinthClearRate[key]).toBe('function');
            expect(groupKeys.has(key)).toBe(false);
        }
    });
});

/**
 * The planners used to answer as though the shop were free: a floor could be
 * told it needed thirteen shrouds while two sat in the bag, with nothing said.
 * These drive the real planner methods over a fixture grid and read the status
 * line they leave behind.
 */
describe('planning against the supplies actually held', () => {
    const supplyItem = (itemHrid, count) => ({
        itemHrid,
        count,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
    });

    /** A square grid of unrevealed rooms, plus the toolbar the planners write to */
    function buildGrid(side) {
        document.body.innerHTML = '';
        const parent = document.createElement('div');
        for (let i = 0; i < side * side; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);

        const status = document.createElement('span');
        status.className = 'mwi-labyrinth-tile-controls-status';
        document.body.appendChild(status);

        labyrinthClearRate.roomData = Array.from({ length: side }, () => new Array(side).fill(null));
        labyrinthClearRate.currentFloor = 5;
        return status;
    }

    const beaconInput = (value) => {
        const input = document.createElement('input');
        input.className = 'mwi-labyrinth-tile-controls-beacon-count';
        input.value = String(value);
        document.body.appendChild(input);
        return input;
    };

    beforeEach(() => {
        settings.map.clear();
        market.loaded = false;
        market.prices = {};
        bag.items = [
            supplyItem('/items/expert_torch', 43),
            supplyItem('/items/expert_shroud', 2),
            supplyItem('/items/advanced_beacon', 3),
        ];
    });

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        bag.items = null;
    });

    test('reads the held counts off the inventory', () => {
        expect(labyrinthClearRate.getSupplyCounts()).toMatchObject({ torch: 43, shroud: 2, beacon: 3, known: true });
    });

    describe('between runs', () => {
        const over = () => ({
            labyrinth: { isActive: false },
            characterInfo: { labyrinthShroudCap: 4 },
            characterSetting: { labyrinthShroudHrid: '/items/expert_shroud' },
        });

        beforeEach(() => {
            bag.items = [supplyItem('/items/basic_shroud', 9), supplyItem('/items/expert_shroud', 2)];
            dataManagerMock.characterData = over();
        });

        afterEach(() => {
            dataManagerMock.characterData = null;
        });

        test('only the picked tier counts', () => {
            const supplies = labyrinthClearRate.getSupplyCounts();

            expect(supplies.shroud).toBe(2);
            expect(labyrinthClearRate.preferredSupplyTier(supplies, 'shroud')).toBe('/items/expert_shroud');
        });

        test('and at most what an entry can carry', () => {
            dataManagerMock.characterData.characterSetting.labyrinthShroudHrid = '/items/basic_shroud';

            expect(labyrinthClearRate.getSupplyCounts().shroud).toBe(4);
        });

        test('prices no more shrouds than the next entry has room for', () => {
            const priced = vi.spyOn(labyrinthClearRate, 'restockNote').mockReturnValue('priced');
            try {
                const note = (short) =>
                    labyrinthClearRate.shortfallRestockNote(labyrinthClearRate.getSupplyCounts(), 'shroud', short);
                expect(note(5)).toBe('priced');
                expect(priced.mock.calls[0][0]).toBe(2);

                dataManagerMock.characterData.characterSetting.labyrinthShroudHrid = '/items/basic_shroud';
                expect(note(2)).toBe('');
            } finally {
                priced.mockRestore();
            }
        });

        test('prices no purchase for a supply the bag holds but nobody picked', () => {
            const priced = vi.spyOn(labyrinthClearRate, 'restockNote').mockReturnValue('priced');
            try {
                const note = () =>
                    labyrinthClearRate.shortfallRestockNote(labyrinthClearRate.getSupplyCounts(), 'shroud', 2);
                dataManagerMock.characterData.characterSetting.labyrinthShroudHrid = '';
                expect(note()).toBe('');

                bag.items = [];
                expect(note()).toBe('priced');
            } finally {
                priced.mockRestore();
            }
        });

        test('with the setting unread the tiers are added, and said to be', () => {
            delete dataManagerMock.characterData.characterSetting;

            const supplies = labyrinthClearRate.getSupplyCounts();

            expect(supplies.shroud).toBe(11);
            expect(labyrinthClearRate.supplyPickNote(supplies, ['shroud'])).toContain('all tiers');
        });

        test('an empty pick counts none, and says so', async () => {
            dataManagerMock.characterData.characterSetting.labyrinthShroudHrid = '';
            const status = buildGrid(4);
            dataManagerMock.characterData.labyrinth.isActive = false;

            expect(labyrinthClearRate.getSupplyCounts().shroud).toBe(0);
            await labyrinthClearRate.runPathCalculation();

            expect(status.textContent).toContain('shroud: none picked for the next run');
        });

        test('the path line says so too', async () => {
            delete dataManagerMock.characterData.characterSetting;
            const status = buildGrid(4);
            dataManagerMock.characterData.labyrinth.isActive = false;

            await labyrinthClearRate.runPathCalculation();

            expect(status.textContent).toContain('shroud count is all tiers (pick not read)');
        });
    });

    // Path calculation only ever runs against a grid on screen — which is a
    // run going, by the same test the supply reader uses (`roomData` present).
    // So every one of these already exercises the mid-run case the bug report
    // was about: a plan drawn while a run is active, whose "buy more" used to
    // suggest a purchase the run itself could never benefit from.
    test('a path needing more shrouds than are held says so without pricing a buy-now purchase', async () => {
        const status = buildGrid(4);

        await labyrinthClearRate.runPathCalculation();

        // Every unrevealed room on the route costs a shroud under the default
        // ? mode, which is exactly how a two-shroud bag meets a five-shroud plan.
        // "left this run" replaces "owned" here — the pile in view is the run's,
        // and mid-run nothing can be bought to grow it before the run ends.
        expect(status.textContent).toMatch(/\d+ shrouds needed · 2 left this run/);
        // Mid-run there is no restock note at all: buying cannot change this
        // run, and the next run's bag is not this summary's business
        expect(status.textContent).not.toContain('restock');
        expect(status.textContent).not.toContain('at ask');
        expect(status.style.color).toBe('#ff8a80');
    });

    test('a path it can afford is not nagged about supplies', async () => {
        bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/expert_shroud', 99)];
        const status = buildGrid(4);

        await labyrinthClearRate.runPathCalculation();

        expect(status.textContent).not.toContain('owned');
        expect(status.textContent).not.toContain('left this run');
        expect(status.textContent).not.toContain('restock');
        expect(status.style.color).toBe('');
    });

    test('the shortfall separates confirmed shrouds from ones the ? mode assumed', async () => {
        const status = buildGrid(4);

        await labyrinthClearRate.runPathCalculation();

        expect(status.textContent).toContain('assumed for unrevealed rooms');
    });

    test('mid-run, a priced shortfall quotes nothing — not this run, not the next', async () => {
        const status = buildGrid(4);
        market.loaded = true;
        market.prices = { '/items/basic_shroud': { ask: 1000 }, '/items/expert_shroud': { ask: 5000 } };

        await labyrinthClearRate.runPathCalculation();

        expect(status.textContent).toMatch(/\d+ shrouds needed · 2 left this run/);
        expect(status.textContent).not.toContain('restock');
        expect(status.textContent).not.toContain('for next run');
        expect(status.textContent).not.toContain('at ask');
    });

    test('mid-run, what the bag already holds counts toward the NEXT run and can clear the shortfall entirely', async () => {
        const status = buildGrid(4);
        // The run's own stock reads as zero (a payload that names the kind but
        // carries none of it), while the bag — what the next run draws from —
        // holds plenty. No price should be quoted when the bag alone covers it.
        labyrinthClearRate._labyrinth = {
            roomData: [[{ roomType: '/labyrinth_room_types/combat' }]],
            supplyItemCountMap: { '/items/expert_shroud': 0 },
        };
        bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/expert_shroud', 999)];
        market.loaded = true;
        market.prices = { '/items/expert_shroud': { ask: 5000 } };

        await labyrinthClearRate.runPathCalculation();

        expect(status.textContent).toMatch(/\d+ shrouds needed · 0 left this run/);
        expect(status.textContent).not.toContain('restock');
        expect(status.textContent).not.toContain('for next run');
        expect(status.textContent).not.toContain('at ask');

        labyrinthClearRate._labyrinth = null;
    });

    // Beacon planning runs against the same on-screen grid as the path
    // calculator, so it is mid-run for the same reason: "owned" becomes
    // "left this run", and the wording is the same fix as the shroud line's.
    test('four beacons set against three left this run plans three and shows both numbers', () => {
        const status = buildGrid(6);
        const input = beaconInput(4);

        labyrinthClearRate.runBeaconCalculation();

        expect(status.textContent).toContain('(4 set / 3 left this run)');
        expect(status.textContent).not.toContain('owned');
        // The field keeps the request — it is the user's setting, not a reading
        // of the bag, and clamping it would lose it as beacons are spent
        expect(input.value).toBe('4');
        expect(document.querySelectorAll('[data-beacon-center="1"]')).toHaveLength(3);
    });

    test('owning none degrades to saying so rather than drawing a plan', () => {
        bag.items = [supplyItem('/items/expert_torch', 43)];
        const status = buildGrid(6);
        beaconInput(4);

        labyrinthClearRate.runBeaconCalculation();

        expect(status.textContent).toBe('No beacons left this run — 4 set / 0 left this run');
        expect(document.querySelectorAll('[data-beacon-center="1"]')).toHaveLength(0);
    });

    test('an unreadable inventory plans what was asked for rather than inventing a limit', () => {
        bag.items = null;
        const status = buildGrid(6);
        beaconInput(4);

        labyrinthClearRate.runBeaconCalculation();

        expect(status.textContent).not.toContain('owned');
        expect(document.querySelectorAll('[data-beacon-center="1"]')).toHaveLength(4);
    });

    describe('the route is planned within the torches held', () => {
        const OPEN = { roomType: '/labyrinth_room_types/rest' };
        /** E U U / . . F, with ? rooms costed as shrouds: the shroud-free way out is 3, 4, 5 (three torches) */
        function buildFloor() {
            const status = buildGrid(3);
            document.querySelectorAll('.LabyrinthPanel_roomCell_abc').forEach((cell, i) => i >= 6 && cell.remove());
            labyrinthClearRate.roomData = [
                [{ isCleared: true }, null, null],
                [OPEN, OPEN, null],
            ];
            settings.map.set('labyrinthPathUnknownMode', 'shroud');
            return status;
        }
        const routeCells = () =>
            [...document.querySelectorAll('.mwi-labyrinth-path-overlay[data-tile-index]')]
                .map((el) => Number(el.dataset.tileIndex))
                .sort((a, b) => a - b);
        /** The run's own stock, as labyrinth_updated carries it (null leaves that kind out of the payload) */
        const stock = (torch, shroud) => {
            labyrinthClearRate._labyrinth = {
                roomData: labyrinthClearRate.roomData,
                ...(torch === null ? {} : { torchItemHrid: '/items/expert_torch', torchCount: torch }),
                ...(shroud === null ? {} : { shroudItemHrid: '/items/expert_shroud', shroudCount: shroud }),
            };
        };

        afterEach(() => {
            labyrinthClearRate._labyrinth = null;
        });

        test('torches enough draw today’s route with no note', async () => {
            const status = buildFloor();
            // Three for this floor, and more than three floors like the next ones take
            stock(60, 5);

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([3, 4, 5]);
            expect(status.textContent).not.toContain('fitted');
            expect(status.textContent).not.toContain('torches run out first');
            expect(status.style.color).toBe('');
        });

        test('one torch short spends a held shroud on a room of the same route', async () => {
            const status = buildFloor();
            stock(2, 1);

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([3, 4, 5]);
            expect(status.textContent).toContain('torches run out first: 1 of 1 shroud, 1 of them to save torches');
            // Nothing had to be given up for it
            expect(status.style.color).toBe('');
            expect(labyrinthClearRate._shroudStepPlan.targets.map((t) => t.idx)).toEqual([3]);
        });

        test('with the shrouds of the run unread, one torch short reshapes the way out and says so', async () => {
            const status = buildFloor();
            stock(2, null);

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([1, 4, 5]);
            expect(status.textContent).toContain('fitted to 2 torches left this run: way out reshaped');
            expect(status.textContent).not.toContain('only 2 torches');
            expect(status.style.color).toBe('#ff8a80');
            expect(labyrinthClearRate._shroudStepPlan.targets.map((t) => t.idx)).toEqual([1]);
        });

        test('no torches left draws nothing and stores no step plan', async () => {
            const status = buildFloor();
            stock(0, 5);

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([]);
            expect(labyrinthClearRate._shroudStepPlan).toBe(null);
            expect(status.textContent).toBe('No route to the exit with 0 torches left this run — the way out needs 1');
            expect(status.style.color).toBe('#ff8a80');
        });

        test('out of reach of the exit, the torch held opens the chest beside the start instead', async () => {
            // E . . / T U F: the way out without a shroud is 1, 2, 5 (three torches); the chest at 3 is one
            const status = buildGrid(3);
            document.querySelectorAll('.LabyrinthPanel_roomCell_abc').forEach((cell, i) => i >= 6 && cell.remove());
            labyrinthClearRate.roomData = [
                [{ isCleared: true }, OPEN, OPEN],
                [{ roomType: '/labyrinth_room_types/treasure' }, null, null],
            ];
            settings.map.set('labyrinthPathUnknownMode', 'shroud');
            stock(1, 0);

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([3]);
            expect(status.textContent).toBe(
                'Exit out of reach this run (1 torch left this run, the way out needs 3) · chests only: 1 chest, 1 room'
            );
            expect(status.style.color).toBe('#ff8a80');
            expect(labyrinthClearRate._shroudStepPlan).toMatchObject({ route: [3], exit: null });
        });

        test('between two equal routes the one with the quicker expected clear time is drawn', async () => {
            bag.items = [supplyItem('/items/expert_torch', 9)];
            buildGrid(2);
            const room = (recommendedLevel) => ({
                roomType: '/labyrinth_room_types/skilling',
                skillHrid: '/skills/woodcutting',
                recommendedLevel,
            });
            labyrinthClearRate.roomData = [
                [{ isCleared: true }, room(10)],
                [room(20), null],
            ];
            // The badge's seconds: the room at level 10 takes twice as long as the one at 20
            const spy = vi
                .spyOn(labyrinthClearRate, 'computeSkillingRoomClear')
                .mockImplementation((skill, level) => ({ clearChance: 1, expectedSeconds: level === 10 ? 100 : 50 }));
            onTestFinished(() => spy.mockRestore());

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([2, 3]);
        });

        test('a hidden exit is neither a "?" nor an unrevealed room, whatever the ? mode', async () => {
            bag.items = [supplyItem('/items/expert_torch', 9), supplyItem('/items/expert_shroud', 9)];
            for (const mode of ['shroud', 'clearable', 'avoid']) {
                const status = buildGrid(2);
                settings.map.set('labyrinthPathUnknownMode', mode);
                labyrinthClearRate.roomData = [
                    [{ isCleared: true }, { ...OPEN }],
                    [{ ...OPEN }, null],
                ];

                await labyrinthClearRate.runPathCalculation();

                const exit = document.querySelector('.mwi-labyrinth-path-overlay[data-tile-index="3"]');
                expect(exit.textContent).toBe('⚑');
                expect(exit.dataset.pending).toBeUndefined();
                expect(status.textContent).not.toContain('unrevealed');
                expect(labyrinthClearRate._shroudStepPlan.unknownIdx.size).toBe(0);
                expect(labyrinthClearRate._shroudStepPlan.targets).toEqual([]);
            }
        });

        test('only the rooms before the exit can be hidden: neither end of the floor is ever a guess', () => {
            const { tiles } = labyrinthClearRate.buildPathTiles([null, null, null, null], {
                threshold: 0.7,
                unknownMode: 'shroud',
                chanceOf: () => null,
            });
            expect(tiles.map((t) => t.isUnknown)).toEqual([false, true, true, false]);
            expect(tiles.map((t) => t.needsShroud)).toEqual([false, true, true, false]);
        });

        test('the exit coming into sight is no reveal: it changes nothing a route is drawn from', () => {
            const seen = (exit, before = { ...OPEN }) =>
                labyrinthClearRate.revealSnapshot(
                    [
                        [{ isCleared: true }, null],
                        [before, exit],
                    ],
                    null
                ).revealed;
            expect(seen({ roomType: '/labyrinth_room_types/descend' })).toBe(seen(null));
            expect(seen(null)).toBe(seen(null, null) + 1);
        });

        test('an unreadable bag plans as today, whatever it would have read', async () => {
            bag.items = null;
            const status = buildFloor();

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([3, 4, 5]);
            expect(status.textContent).not.toContain('fitted');
        });

        test('the bag standing in for an unread run stock is never a limit: today’s route, today’s warning', async () => {
            // No stock in the payload: the reading falls back to the bag, flagged stale, which reads no torches
            bag.items = [supplyItem('/items/expert_shroud', 5)];
            const status = buildFloor();

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([3, 4, 5]);
            expect(status.textContent).toContain('only 0 torches for 3 entries');
            expect(status.textContent).not.toContain('fitted');
        });

        test('a kind the payload does not name is not read as none held', async () => {
            // The payload names shrouds only: its torches read 0 without being 0
            const status = buildFloor();
            stock(null, 5);

            await labyrinthClearRate.runPathCalculation();

            expect(routeCells()).toEqual([3, 4, 5]);
            expect(status.textContent).not.toContain('No route');
        });
    });

    describe('re-pathing when the held supplies change', () => {
        const OPEN = { roomType: '/labyrinth_room_types/rest' };
        /** E U U / . . F with ? rooms costed as shrouds: the shroud-free way out is 3, 4, 5 */
        const floorRooms = (cleared = []) => {
            const rooms = [
                [{ isCleared: true }, null, null],
                [{ ...OPEN }, { ...OPEN }, null],
            ];
            for (const idx of cleared) rooms[Math.floor(idx / 3)][idx % 3] = { ...OPEN, isCleared: true };
            return rooms;
        };
        /** A labyrinth_updated for this floor, carrying the run's own stock the way the server does */
        const message = (torch, shroud, rooms = floorRooms()) => ({
            labyrinth: {
                currentFloor: 5,
                roomData: rooms,
                torchItemHrid: '/items/expert_torch',
                torchCount: torch,
                shroudItemHrid: '/items/expert_shroud',
                shroudCount: shroud,
            },
        });
        const switches = { off: new Set() };

        async function drawWith(torch, shroud) {
            buildGrid(3);
            document.querySelectorAll('.LabyrinthPanel_roomCell_abc').forEach((cell, i) => i >= 6 && cell.remove());
            settings.map.set('labyrinthPathUnknownMode', 'shroud');
            labyrinthClearRate.roomData = floorRooms();
            labyrinthClearRate.onLabyrinthUpdated(message(torch, shroud));
            await labyrinthClearRate.runPathCalculation();
        }
        const repathPending = () => !!labyrinthClearRate.autoPathTimer;

        beforeEach(() => {
            vi.useFakeTimers();
            switches.off = new Set(['labyrinthAutoCalcTiles']);
            configMock.getSetting.mockImplementation((key) => !switches.off.has(key));
            // A plan, a baseline or a re-path an earlier suite left behind is not this suite's
            labyrinthClearRate.cancelAutoPath();
            labyrinthClearRate._supplySig = null;
            labyrinthClearRate._planSupplyMark = null;
        });

        afterEach(() => {
            labyrinthClearRate.cancelAutoPath();
            labyrinthClearRate.clearStepHold();
            labyrinthClearRate._labyrinth = null;
            labyrinthClearRate._runStamp = null;
            labyrinthClearRate._supplySig = null;
            labyrinthClearRate._planSupplyMark = null;
            configMock.getSetting.mockImplementation(() => true);
            vi.useRealTimers();
        });

        test('a torch lost that the plan counted on re-paths, and Next waits for it', async () => {
            await drawWith(60, 5);
            expect(repathPending()).toBe(false);

            labyrinthClearRate.onLabyrinthUpdated(message(2, 5));

            expect(repathPending()).toBe(true);
            expect(labyrinthClearRate.stepHoldActive()).toBe(true);
            expect(labyrinthClearRate.describeNextStep().code).toBe('pathing');
        });

        test('the torch the plan itself spends on its next room does not re-path', async () => {
            await drawWith(60, 5);

            labyrinthClearRate.onLabyrinthUpdated(message(59, 5, floorRooms([3])));

            expect(repathPending()).toBe(false);
        });

        test('a shroud spent on a room it was planned for, to save a torch, does not re-path', async () => {
            await drawWith(2, 1);
            expect(labyrinthClearRate._shroudStepPlan.targets.map((t) => t.idx)).toEqual([3]);

            labyrinthClearRate.onLabyrinthUpdated(message(2, 0, floorRooms([3])));

            expect(repathPending()).toBe(false);
        });

        test('an unchanged count does not re-path, so a re-path cannot set off another', async () => {
            await drawWith(3, 5);

            labyrinthClearRate.onLabyrinthUpdated(message(3, 5));

            expect(repathPending()).toBe(false);
        });

        test('more torches than a cut-down plan had re-paths it', async () => {
            // Two torches and a shroud: one room is shrouded to save a torch
            await drawWith(2, 1);
            expect(labyrinthClearRate._planSupplyMark.limited).toBe(true);

            labyrinthClearRate.onLabyrinthUpdated(message(5, 1));

            expect(repathPending()).toBe(true);
        });

        test('more held than a plan that already fitted changes nothing', async () => {
            await drawWith(60, 5);

            labyrinthClearRate.onLabyrinthUpdated(message(66, 5));

            expect(repathPending()).toBe(false);
        });

        test('nothing drawn because the exit was out of reach: a torch more re-paths', async () => {
            await drawWith(0, 5);
            expect(labyrinthClearRate._shroudStepPlan).toBe(null);

            labyrinthClearRate.onLabyrinthUpdated(message(1, 5));

            expect(repathPending()).toBe(true);
        });

        test('with re-path on reveal off, a supply change does not re-path either', async () => {
            await drawWith(3, 5);
            switches.off.add('labyrinthAutoPathOnReveal');

            labyrinthClearRate.onLabyrinthUpdated(message(2, 5));

            expect(repathPending()).toBe(false);
            expect(labyrinthClearRate.stepHoldActive()).toBe(false);
        });

        test('a torch spent entering the next room of an exactly-fitted plan neither re-paths nor leaves a stale count', async () => {
            // Two torches and a shroud: shroud 3, then rooms 4 and the exit (5) for the two torches
            await drawWith(2, 1);
            const status = document.querySelector('.mwi-labyrinth-tile-controls-status');
            expect(status.textContent).toContain('torches run out first: 1 of 1 shroud');

            // Room 4 entered (the torch goes on entry) and still being fought
            labyrinthClearRate.onLabyrinthUpdated({
                labyrinth: { ...message(1, 1).labyrinth, pathData: '[{"x":1,"y":1}]' },
            });

            expect(repathPending()).toBe(false);
            expect(status.textContent).toContain('torches run out first: 1 of 1 shroud');
            expect(status.textContent).not.toMatch(/only|2 torches/);
        });

        test('a torch spent on a fully funded plan does not read as a shortage (Codex #1259)', async () => {
            // Five shrouds: the route needs no cut, two torches for its two entries
            await drawWith(2, 5);
            const status = document.querySelector('.mwi-labyrinth-tile-controls-status');
            expect(status.textContent).not.toContain('only');

            // The first planned room entered: one torch left for the one entry still to make
            labyrinthClearRate.onLabyrinthUpdated({
                labyrinth: { ...message(1, 5).labyrinth, pathData: '[{"x":1,"y":1}]' },
            });

            expect(status.textContent).not.toContain('only 1 torches');
            expect(status.textContent).not.toContain('only');
        });

        test('a chests-only plan whose rooms now cost more torches than held re-paths', async () => {
            // E . . / T U F with one torch: the exit is out of reach, the chest at 3 is the plan
            buildGrid(3);
            document.querySelectorAll('.LabyrinthPanel_roomCell_abc').forEach((cell, i) => i >= 6 && cell.remove());
            settings.map.set('labyrinthPathUnknownMode', 'shroud');
            const rooms = () => [
                [{ isCleared: true }, { ...OPEN }, { ...OPEN }],
                [{ roomType: '/labyrinth_room_types/treasure' }, null, null],
            ];
            labyrinthClearRate.roomData = rooms();
            labyrinthClearRate.onLabyrinthUpdated(message(1, 0, rooms()));
            await labyrinthClearRate.runPathCalculation();
            expect(labyrinthClearRate._shroudStepPlan).toMatchObject({ route: [3], exit: null });

            // The torch goes elsewhere (the chest is not the room being run): the plan cannot be finished
            labyrinthClearRate.onLabyrinthUpdated(message(0, 0, rooms()));

            expect(repathPending()).toBe(true);
        });

        test('the next floor has no plan of its own yet, so its first count change does not re-path', async () => {
            await drawWith(3, 5);

            const next = (torch) => ({ labyrinth: { ...message(torch, 5).labyrinth, currentFloor: 6 } });
            labyrinthClearRate.onLabyrinthUpdated(next(3));
            labyrinthClearRate.onLabyrinthUpdated(next(1));

            expect(repathPending()).toBe(false);
        });

        test('a new run on the same floor number starts without the last run’s route', async () => {
            await drawWith(3, 5);
            const withRun = (startedAt, rooms) => ({
                labyrinth: { ...message(3, 5, rooms).labyrinth, startedAt },
            });
            labyrinthClearRate.onLabyrinthUpdated(withRun('2026-12-01T10:00:00.006Z'));
            // Re-drawn under the run's own stamp, as a Path press in that run would
            await labyrinthClearRate.runPathCalculation();
            expect(labyrinthClearRate._shroudStepPlan).not.toBeNull();
            expect(labyrinthClearRate.describeNextStep().code).not.toBe('no-plan');

            // The ending keeps the floor it ended on (fixture `exit`), then the next run opens on that floor again
            labyrinthClearRate.onLabyrinthUpdated({
                labyrinth: { isActive: false, currentFloor: 5, roomData: [], startedAt: '2026-12-01T10:00:00.006Z' },
            });
            labyrinthClearRate.onLabyrinthUpdated(withRun('2026-12-01T11:30:00.00649767Z', floorRooms()));

            expect(labyrinthClearRate._shroudStepPlan).toBeNull();
            expect(labyrinthClearRate.describeNextStep().code).toBe('no-plan');
        });

        test('the message that ends a run clears its route at once', async () => {
            await drawWith(3, 5);
            expect(labyrinthClearRate.describeNextStep().code).not.toBe('no-plan');

            const status = vi.spyOn(labyrinthClearRate, 'setTileStatus');
            labyrinthClearRate.onLabyrinthUpdated({
                labyrinth: { isActive: false, currentFloor: 5, roomData: [], startedAt: '2026-12-01T10:00:00.006Z' },
            });

            expect(labyrinthClearRate._shroudStepPlan).toBeNull();
            expect(labyrinthClearRate.describeNextStep().code).toBe('no-plan');
            expect(status).toHaveBeenLastCalledWith('');
            status.mockRestore();
        });

        test('a new run whose predecessor’s ending was never seen still starts without its route', async () => {
            await drawWith(3, 5);
            const withRun = (startedAt, rooms) => ({
                labyrinth: { ...message(3, 5, rooms).labyrinth, startedAt },
            });
            labyrinthClearRate.onLabyrinthUpdated(withRun('2026-12-01T10:00:00.006Z'));
            await labyrinthClearRate.runPathCalculation();
            expect(labyrinthClearRate._shroudStepPlan).not.toBeNull();

            labyrinthClearRate.onLabyrinthUpdated(withRun('2026-12-01T11:30:00.00649767Z', floorRooms()));

            expect(labyrinthClearRate._shroudStepPlan).toBeNull();
        });

        test('a later message of the same run, at the other timestamp precision, keeps the route', async () => {
            await drawWith(3, 5);
            const withRun = (startedAt) => ({ labyrinth: { ...message(3, 5).labyrinth, startedAt } });
            labyrinthClearRate.onLabyrinthUpdated(withRun('2026-12-01T10:00:00.00649767Z'));
            await labyrinthClearRate.runPathCalculation();

            labyrinthClearRate.onLabyrinthUpdated(withRun('2026-12-01T10:00:00.006Z'));

            expect(labyrinthClearRate._shroudStepPlan).not.toBeNull();
        });

        test('a run ending mid-floor does not re-path, whatever the bag then reads', async () => {
            await drawWith(3, 5);

            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { isActive: false, currentFloor: 0 } });
            bag.items = [supplyItem('/items/expert_torch', 1)];
            labyrinthClearRate.onSupplyCountsMaybeChanged();

            expect(repathPending()).toBe(false);
        });

        test('a bag that only stands in for the run’s unread stock never re-paths', async () => {
            // No stock in the payload: the plan was drawn against the bag, flagged stale, so not held to it
            bag.items = [supplyItem('/items/expert_torch', 9)];
            buildGrid(3);
            document.querySelectorAll('.LabyrinthPanel_roomCell_abc').forEach((cell, i) => i >= 6 && cell.remove());
            settings.map.set('labyrinthPathUnknownMode', 'shroud');
            labyrinthClearRate.roomData = floorRooms();
            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 5, roomData: floorRooms() } });
            await labyrinthClearRate.runPathCalculation();
            expect(labyrinthClearRate._planSupplyMark.known).toBe(false);

            bag.items = [supplyItem('/items/expert_torch', 1)];
            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 5, roomData: floorRooms() } });

            expect(repathPending()).toBe(false);
        });

        test('the run’s stock appearing in the payload after a stale reading re-paths', async () => {
            bag.items = [supplyItem('/items/expert_torch', 9)];
            buildGrid(3);
            document.querySelectorAll('.LabyrinthPanel_roomCell_abc').forEach((cell, i) => i >= 6 && cell.remove());
            settings.map.set('labyrinthPathUnknownMode', 'shroud');
            labyrinthClearRate.roomData = floorRooms();
            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 5, roomData: floorRooms() } });
            await labyrinthClearRate.runPathCalculation();

            labyrinthClearRate.onLabyrinthUpdated(message(1, 5));

            expect(repathPending()).toBe(true);
        });
    });

    describe('the Beacons plan follows the beacons held', () => {
        /** A labyrinth_updated for the 6×6 floor, carrying the run's beacon stock */
        const message = (beacon) => ({
            labyrinth: {
                currentFloor: 5,
                roomData: Array.from({ length: 6 }, () => new Array(6).fill(null)),
                beaconItemHrid: '/items/advanced_beacon',
                beaconCount: beacon,
            },
        });
        const centers = () => document.querySelectorAll('[data-beacon-center="1"]').length;

        /** The count set in the calculator's own toolbar, which the first labyrinth message puts up */
        function planWith(beacon, count = 5) {
            buildGrid(6);
            labyrinthClearRate.onLabyrinthUpdated(message(beacon));
            const input = document.querySelector('.mwi-labyrinth-tile-controls-beacon-count');
            input.value = String(count);
            labyrinthClearRate.markBeaconCountManual(input);
            labyrinthClearRate.runBeaconCalculation();
            return document.querySelector('.mwi-labyrinth-tile-controls-status');
        }

        beforeEach(() => {
            configMock.getSetting.mockImplementation((key) => key !== 'labyrinthAutoCalcTiles');
            labyrinthClearRate._supplySig = null;
            labyrinthClearRate._planSupplyMark = null;
        });

        afterEach(() => {
            labyrinthClearRate.cancelAutoPath();
            labyrinthClearRate.clearStepHold();
            labyrinthClearRate._labyrinth = null;
            labyrinthClearRate._stagedBeaconPlan = null;
            labyrinthClearRate._beaconPlanCells = null;
            configMock.getSetting.mockImplementation(() => true);
        });

        test('five set with four held plans four, as before', () => {
            const status = planWith(4);
            expect(centers()).toBe(4);
            expect(status.textContent).toContain('(5 set / 4 left this run)');
        });

        test('fewer held than the plan still has to place re-plans it down', () => {
            planWith(4);

            labyrinthClearRate.onLabyrinthUpdated(message(2));

            expect(centers()).toBe(2);
        });

        test('more held than a clamped plan had re-plans it up to the count set', () => {
            planWith(4);

            labyrinthClearRate.onLabyrinthUpdated(message(6));

            expect(centers()).toBe(5);
        });

        test('a beacon placed as planned does not re-plan the rest', () => {
            planWith(4);
            const plan = labyrinthClearRate._beaconPlanCells;
            const [first, ...rest] = plan.centers.map((c) => ({ idx: c.idx, watch: [...c.watch] }));
            // The first beacon goes down: its rooms are revealed and one beacon fewer is held
            const rooms = Array.from({ length: 6 }, () => new Array(6).fill(null));
            for (const idx of first.watch)
                rooms[Math.floor(idx / 6)][idx % 6] = { roomType: '/labyrinth_room_types/rest' };

            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { ...message(3).labyrinth, roomData: rooms } });

            expect(labyrinthClearRate._beaconPlanCells).toBe(plan);
            expect(labyrinthClearRate._beaconPlanCells.centers.map((c) => c.idx)).toEqual(rest.map((c) => c.idx));
        });

        test('beacons planned for later do not count as ones to place now', () => {
            // Four set and held, eight planned for: four now, four later. Six held covers the four now.
            buildGrid(6);
            labyrinthClearRate.onLabyrinthUpdated(message(4));
            const input = document.querySelector('.mwi-labyrinth-tile-controls-beacon-count');
            input.value = '4';
            labyrinthClearRate.markBeaconCountManual(input);
            settings.map.set('labyrinthBeaconPlanFor', 8);
            const planFor = document.querySelector('.mwi-labyrinth-tile-controls-beacon-plan-for');
            if (planFor) planFor.value = '8';
            labyrinthClearRate.runBeaconCalculation();
            const plan = labyrinthClearRate._beaconPlanCells;
            expect(plan.centers.some((c) => c.later)).toBe(true);

            labyrinthClearRate.onLabyrinthUpdated(message(6));

            expect(labyrinthClearRate._beaconPlanCells).toBe(plan);
        });

        test('with re-path on reveal off the plan is left as drawn', () => {
            planWith(4);
            configMock.getSetting.mockImplementation(
                (key) => key !== 'labyrinthAutoCalcTiles' && key !== 'labyrinthAutoPathOnReveal'
            );

            labyrinthClearRate.onLabyrinthUpdated(message(2));

            expect(centers()).toBe(4);
        });

        test('a plan that was not clamped stays put when more are held', () => {
            planWith(4, 3);
            const before = [...document.querySelectorAll('[data-beacon-center="1"]')].map((el) => el.textContent);

            labyrinthClearRate.onLabyrinthUpdated(message(9));

            expect(centers()).toBe(3);
            expect([...document.querySelectorAll('[data-beacon-center="1"]')].map((el) => el.textContent)).toEqual(
                before
            );
        });
    });

    describe('planning for more beacons than are placed now', () => {
        const planForInput = (value) => {
            const input = document.createElement('input');
            input.className = 'mwi-labyrinth-tile-controls-beacon-plan-for';
            input.value = String(value);
            document.body.appendChild(input);
            return input;
        };
        const labels = () =>
            [...document.querySelectorAll('[data-beacon-center="1"]')].map((el) => el.textContent).sort();
        const drawn = () => document.querySelectorAll('.LabyrinthPanel_roomCell_abc');
        const reveal = (cellIdxs, side) => {
            for (const i of cellIdxs) {
                labyrinthClearRate.roomData[Math.floor(i / side)][i % side] = {
                    roomType: '/labyrinth_room_types/combat',
                };
            }
        };

        beforeEach(() => {
            bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/advanced_beacon', 9)];
            labyrinthClearRate._stagedBeaconPlan = null;
        });

        describe('the automatic count is shown in the field as a count that round-trips', () => {
            const nowCenters = () =>
                [...document.querySelectorAll('[data-beacon-center="1"]:not([data-beacon-later])')]
                    .map((el) => [...drawn()].indexOf(el.parentElement))
                    .sort((x, y) => x - y);
            const settingNow = () => settings.map.get('labyrinthBeaconCount');
            /** Run with a fresh count field holding `value` typed by hand (no automatic mark) */
            const runTyped = (value) => {
                document.querySelector('.mwi-labyrinth-tile-controls-beacon-count').remove();
                const input = beaconInput(value);
                labyrinthClearRate.runBeaconCalculation();
                return input;
            };

            afterEach(() => {
                labyrinthClearRate._beaconAutoShown = null;
            });

            test.each([
                ['no plan-for', 0],
                ['a plan-for of 6', 6],
            ])('nothing used, %s: the field shows the plan size and stays automatic', (_name, planFor) => {
                buildGrid(7);
                const input = beaconInput(0);
                planForInput(planFor);
                labyrinthClearRate.runBeaconCalculation();

                const auto = nowCenters();
                expect(auto.length).toBeGreaterThan(0);
                expect(input.value).toBe(String(auto.length));
                expect(input.dataset.autoShown).toBe(String(auto.length));
                expect(input.style.fontStyle).toBe('italic');
                expect(settingNow()).toBe(0);

                // Pressing again reads the shown number as automatic, not as a request
                labyrinthClearRate.runBeaconCalculation();
                expect(settingNow()).toBe(0);
                expect(nowCenters()).toEqual(auto);

                // The same number typed by hand draws the same beacons now
                const typed = runTyped(auto.length);
                expect(settingNow()).toBe(auto.length);
                expect(typed.dataset.autoShown).toBeUndefined();
                expect(nowCenters()).toEqual(auto);

                // One step up is one more beacon now
                runTyped(auto.length + 1);
                expect(nowCenters()).toHaveLength(auto.length + 1);
            });

            test.each([
                ['no plan-for', 0],
                ['a plan-for of 6', 6],
            ])(
                'one beacon used, %s: the field counts the used one, so one step up is still one more',
                (_n, planFor) => {
                    buildGrid(7);
                    const input = beaconInput(0);
                    planForInput(planFor);
                    labyrinthClearRate.runBeaconCalculation();
                    const first = Number(input.value);
                    expect(first).toBeGreaterThan(1);
                    // B1 goes down
                    reveal(labyrinthClearRate._stagedBeaconPlan.all[0].watch, 7);

                    labyrinthClearRate.runBeaconCalculation();
                    const auto = nowCenters();
                    expect(settingNow()).toBe(0);
                    // Used on this floor plus placed now, never the bare "placed now"
                    expect(Number(input.value)).toBe(1 + auto.length);
                    expect(input.title).toContain('1 already used');

                    runTyped(1 + auto.length);
                    expect(nowCenters()).toEqual(auto);

                    runTyped(2 + auto.length);
                    expect(nowCenters()).toHaveLength(auto.length + 1);
                }
            );

            test('a number typed over the automatic one is a request; the same number is not', () => {
                buildGrid(7);
                const input = beaconInput(0);
                planForInput(0);
                labyrinthClearRate.runBeaconCalculation();
                const shown = Number(input.value);

                input.value = String(shown + 2);
                labyrinthClearRate.runBeaconCalculation();
                expect(settingNow()).toBe(shown + 2);
                expect(input.dataset.autoShown).toBeUndefined();
                expect(input.style.fontStyle).toBe('');

                // ⟲ goes back to automatic, and the next plan fills the field again
                labyrinthClearRate.resetBeaconCountToAuto();
                expect(input.value).toBe('0');
                labyrinthClearRate.runBeaconCalculation();
                expect(settingNow()).toBe(0);
                expect(Number(input.value)).toBe(shown);
            });

            test('a path already open shows 0 and stays automatic', () => {
                const status = buildGrid(3);
                for (let i = 0; i < 9; i++) reveal([i], 3);
                const input = beaconInput(0);
                planForInput(0);
                labyrinthClearRate.runBeaconCalculation();
                expect(status.textContent).toContain('no beacons needed');
                expect(input.value).toBe('0');
                expect(settingNow()).toBe(0);
            });
        });

        test('plan-for equal to the count draws exactly what no plan-for draws', () => {
            const status = buildGrid(7);
            beaconInput(2);
            labyrinthClearRate.runBeaconCalculation();
            const before = { status: status.textContent, html: [...drawn()].map((c) => c.innerHTML) };

            const status2 = buildGrid(7);
            beaconInput(2);
            planForInput(2);
            labyrinthClearRate.runBeaconCalculation();

            expect(status2.textContent).toBe(before.status);
            expect([...drawn()].map((c) => c.innerHTML)).toEqual(before.html);
            expect(document.querySelectorAll('[data-beacon-later]')).toHaveLength(0);
        });

        test('plan-for equal to the count is the ordinary plan even when the bag clamps the count', () => {
            bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/advanced_beacon', 3)];
            const status = buildGrid(7);
            beaconInput(4);
            labyrinthClearRate.runBeaconCalculation();
            const before = { status: status.textContent, html: [...drawn()].map((c) => c.innerHTML) };

            const status2 = buildGrid(7);
            beaconInput(4);
            planForInput(4);
            labyrinthClearRate.runBeaconCalculation();

            expect(status2.textContent).toBe(before.status);
            expect(status2.textContent).toContain('(4 set / 3 left this run)');
            expect([...drawn()].map((c) => c.innerHTML)).toEqual(before.html);
            expect(document.querySelectorAll('[data-beacon-later]')).toHaveLength(0);
        });

        test('two now of five draws all five, the last three dashed as later', () => {
            const status = buildGrid(7);
            beaconInput(2);
            planForInput(5);

            labyrinthClearRate.runBeaconCalculation();

            expect(labels()).toEqual(['B1', 'B2', 'B3', 'B4', 'B5']);
            const later = [...document.querySelectorAll('[data-beacon-center="1"][data-beacon-later="1"]')];
            expect(later.map((el) => el.textContent).sort()).toEqual(['B3', 'B4', 'B5']);
            expect(later[0].style.borderStyle).toBe('dashed');
            expect(later[0].firstChild.title).toContain('Later');
            const now = document.querySelector('[data-beacon-center="1"]:not([data-beacon-later])');
            expect(now.firstChild.title).toContain('Place now');
            expect(status.textContent).toContain('Beacons: 2 now of 5 planned');
            expect(status.textContent).toContain('B3–B5 later');
            expect(status.textContent).toMatch(/reveals \d+ new rooms now, \d+ with all/);
            expect(settings.map.get('labyrinthBeaconPlanFor')).toBe(5);
        });

        test('the supply check is against the beacons placed now, not the whole plan', () => {
            bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/advanced_beacon', 2)];
            const status = buildGrid(7);
            beaconInput(2);
            planForInput(5);

            labyrinthClearRate.runBeaconCalculation();

            expect(status.textContent).not.toContain('left this run');
            expect(status.style.color).toBe('');
        });

        test('a plan-for field past the ceiling is clamped to 20', () => {
            buildGrid(5);
            beaconInput(1);
            const input = planForInput(99);

            labyrinthClearRate.runBeaconCalculation();

            expect(input.value).toBe('20');
            expect(settings.map.get('labyrinthBeaconPlanFor')).toBe(20);
        });

        test('re-planning after B1 and B2 are revealed continues the same plan as B3 onward', () => {
            buildGrid(7);
            beaconInput(2);
            planForInput(5);
            labyrinthClearRate.runBeaconCalculation();
            const centers = labyrinthClearRate._stagedBeaconPlan.all;
            for (const c of centers.slice(0, 2)) reveal(c.watch, 7);

            const status = document.querySelector('.mwi-labyrinth-tile-controls-status');
            labyrinthClearRate.runBeaconCalculation();

            expect(status.textContent).toContain('Continuing the 5-beacon plan (2 used)');
            expect(labels()).toEqual(['B3', 'B4', 'B5']);
            expect(labyrinthClearRate._stagedBeaconPlan.all.map((c) => c.idx)).toEqual(
                centers.slice(2).map((c) => c.idx)
            );
        });

        test('raising the count to the staged total after two are spent draws only the remaining one', () => {
            buildGrid(7);
            const count = beaconInput(2);
            const input = planForInput(3);
            labyrinthClearRate.runBeaconCalculation();
            for (const c of labyrinthClearRate._stagedBeaconPlan.all.slice(0, 2)) reveal(c.watch, 7);

            count.value = '3';
            input.value = '3';
            labyrinthClearRate.runBeaconCalculation();

            expect(document.querySelectorAll('[data-beacon-center="1"]')).toHaveLength(1);
        });

        test('a count already fully spent says so instead of planning it all again', () => {
            const status = buildGrid(7);
            const count = beaconInput(2);
            planForInput(0);
            labyrinthClearRate.runBeaconCalculation();
            for (const c of labyrinthClearRate._beaconPlanCells.centers) reveal(c.watch, 7);

            count.value = '2';
            labyrinthClearRate.runBeaconCalculation();

            expect(document.querySelectorAll('[data-beacon-center="1"]')).toHaveLength(0);
            expect(status.textContent).toContain('All 2 beacons set for this floor are used');
        });

        test('a spent count with the way out already open says no beacons are needed, not that they ran out', () => {
            const status = buildGrid(7);
            const count = beaconInput(2);
            planForInput(0);
            labyrinthClearRate.runBeaconCalculation();
            for (const c of labyrinthClearRate._beaconPlanCells.centers) reveal(c.watch, 7);
            reveal(
                Array.from({ length: 49 }, (_, i) => i),
                7
            );

            count.value = '2';
            labyrinthClearRate.runBeaconCalculation();

            expect(status.textContent).toContain('Path to the exit is already revealed');
            expect(status.textContent).not.toContain('are used');
            expect(labyrinthClearRate._beaconPlanCells).toBeNull();
        });

        test('lowering plan-for after three are used redraws for the new total, never the old B6', () => {
            const status = buildGrid(7);
            beaconInput(0);
            const input = planForInput(6);
            labyrinthClearRate.runBeaconCalculation();
            expect(labels()).toContain('B6');
            for (const c of labyrinthClearRate._stagedBeaconPlan.all.slice(0, 3)) reveal(c.watch, 7);

            input.value = '5';
            labyrinthClearRate.runBeaconCalculation();

            expect(labels()).not.toContain('B6');
            expect(labels()[0]).toBe('B4');
            expect(status.textContent).not.toContain('B6');
            expect(labyrinthClearRate._stagedBeaconPlan.planFor).toBe(5);
        });

        test('beacons used from an ordinary plan still count when plan-for is raised on the same floor', () => {
            const status = buildGrid(7);
            beaconInput(2);
            const input = planForInput(0);
            labyrinthClearRate.runBeaconCalculation();
            for (const c of labyrinthClearRate._beaconPlanCells.centers) reveal(c.watch, 7);

            input.value = '5';
            labyrinthClearRate.runBeaconCalculation();

            expect(labels()[0]).toBe('B3');
            expect(labels()).not.toContain('B1');
            expect(status.textContent).toContain('B3–B5 later');
        });

        test('plan-for lowered to the beacons used, then raised again, still counts them', () => {
            buildGrid(7);
            beaconInput(0);
            const input = planForInput(6);
            labyrinthClearRate.runBeaconCalculation();
            for (const c of labyrinthClearRate._stagedBeaconPlan.all.slice(0, 3)) reveal(c.watch, 7);

            input.value = '3';
            labyrinthClearRate.runBeaconCalculation();
            input.value = '6';
            labyrinthClearRate.runBeaconCalculation();

            expect(labels()[0]).toBe('B4');
            expect(labyrinthClearRate._stagedBeaconPlan.placedBefore).toBe(3);
        });

        // An 8x8 floor (floor 5 and up) is what a live run beacons on
        test('a beacon used out of a bag-clamped count still leaves the next one to place now', () => {
            bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/advanced_beacon', 2)];
            const status = buildGrid(8);
            beaconInput(2);
            planForInput(5);
            labyrinthClearRate.runBeaconCalculation();
            expect(status.textContent).toContain('Beacons: 2 now of 5 planned');

            // B1 goes down: its rooms are revealed and the bag holds one fewer
            reveal(labyrinthClearRate._stagedBeaconPlan.all[0].watch, 8);
            bag.items = [supplyItem('/items/expert_torch', 43), supplyItem('/items/advanced_beacon', 1)];
            labyrinthClearRate.runBeaconCalculation();

            expect(status.textContent).toContain('Beacons: 1 now of 5 planned');
            const now = [...document.querySelectorAll('[data-beacon-center="1"]:not([data-beacon-later])')];
            expect(now.map((el) => el.textContent)).toEqual(['B2']);
        });

        test('another character on the same floor number and grid size does not inherit the used beacons', async () => {
            const dm = await import('../../core/data-manager.js');
            buildGrid(8);
            beaconInput(0);
            planForInput(5);
            labyrinthClearRate.runBeaconCalculation();
            for (const c of labyrinthClearRate._stagedBeaconPlan.all.slice(0, 2)) reveal(c.watch, 8);

            dm.default.getCurrentCharacterId.mockReturnValue('someone-else');
            try {
                labyrinthClearRate.runBeaconCalculation();
                expect(labyrinthClearRate._stagedBeaconPlan.placedBefore).toBe(0);
                expect(labels()).toContain('B1');
                expect(document.querySelector('.mwi-labyrinth-tile-controls-status').textContent).not.toContain(
                    'Continuing'
                );
            } finally {
                dm.default.getCurrentCharacterId.mockReturnValue('me');
            }
        });

        test('teardown drops the floor beacon record', () => {
            buildGrid(8);
            beaconInput(0);
            planForInput(5);
            labyrinthClearRate.runBeaconCalculation();
            expect(labyrinthClearRate._stagedBeaconPlan).not.toBeNull();

            labyrinthClearRate._teardown();

            expect(labyrinthClearRate._stagedBeaconPlan).toBeNull();
        });

        test('the drawn plan is the one the planner settings ask for', async () => {
            const { computeBeaconPlan } = await import('./labyrinth-pathing.js');
            configMock.getSetting.mockImplementation((key) => key !== 'labyrinthBeaconNearExit');
            settings.map.set('labyrinthBeaconPriority', 'holes');
            try {
                buildGrid(8);
                beaconInput(5);
                labyrinthClearRate.runBeaconCalculation();
                const drawn = labyrinthClearRate._beaconPlanCells.centers.map((c) => c.idx);
                const revealed = new Array(64).fill(false);
                revealed[0] = true;
                const expected = computeBeaconPlan(revealed, 8, 5, { priority: 'holes', routes: 2, nearExit: false });
                expect([...drawn].sort((a, b) => a - b)).toEqual([...expected.beacons].sort((a, b) => a - b));
                expect(labyrinthClearRate._stagedBeaconPlan.optionsKey).toBe('holes|2|0|1');
            } finally {
                configMock.getSetting.mockImplementation(() => true);
            }
        });

        test('the plan-for count is a standing setting a new floor keeps', () => {
            buildGrid(7);
            settings.map.set('labyrinthBeaconPlanFor', 5);
            labyrinthClearRate.currentFloor = 3;

            labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });
            clearTimeout(labyrinthClearRate.pruneTileTimer);
            clearTimeout(labyrinthClearRate.autoTileTimer);
            labyrinthClearRate.pruneTileTimer = null;
            labyrinthClearRate.autoTileTimer = null;

            expect(settings.map.get('labyrinthBeaconPlanFor')).toBe(5);
            expect(labyrinthClearRate._stagedBeaconPlan).toBeNull();
        });
    });
});

/**
 * The beacon count belongs to the floor in front of you, not to the account: a
 * count chosen because one map was worth four beacons used to follow you onto
 * every floor after it, silently. It now resets to the automatic minimum on
 * arrival, and there is a button for saying so mid-floor.
 */
describe('the beacon count as a per-floor override', () => {
    /** Just the toolbar pieces the reset touches, without the rest of the panel */
    function buildToolbar(count) {
        document.body.innerHTML = '';
        const input = document.createElement('input');
        input.className = 'mwi-labyrinth-tile-controls-beacon-count';
        input.value = String(count);
        document.body.appendChild(input);
        const status = document.createElement('span');
        status.className = 'mwi-labyrinth-tile-controls-status';
        document.body.appendChild(status);
        settings.map.set('labyrinthBeaconCount', count);
        return { input, status };
    }

    afterEach(() => {
        // onLabyrinthUpdated arms a couple of repaint timers; nothing in these
        // tests is about them, and they outlive the DOM they would draw into
        clearTimeout(labyrinthClearRate.pruneTileTimer);
        clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.pruneTileTimer = null;
        labyrinthClearRate.autoTileTimer = null;
        document.body.innerHTML = '';
        settings.map.clear();
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._labyrinth = null;
    });

    test('the reset button drops a manual count back to the automatic minimum', () => {
        const { input, status } = buildToolbar(4);

        expect(labyrinthClearRate.resetBeaconCountToAuto(true)).toBe(true);

        expect(input.value).toBe('0');
        expect(settings.map.get('labyrinthBeaconCount')).toBe(0);
        expect(status.textContent).toContain('min');
    });

    test('resetting what is already automatic reports no change', () => {
        const { input } = buildToolbar(0);

        expect(labyrinthClearRate.resetBeaconCountToAuto()).toBe(false);
        expect(input.value).toBe('0');
        expect(settings.map.get('labyrinthBeaconCount')).toBe(0);
    });

    test('a new floor starts back on the automatic minimum', () => {
        const { input } = buildToolbar(4);
        labyrinthClearRate.currentFloor = 3;

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });

        expect(settings.map.get('labyrinthBeaconCount')).toBe(0);
        expect(input.value).toBe('0');
    });

    test('a new floor releases a Path still running on the old one, so a press there is not refused', () => {
        buildToolbar(4);
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate.pathCalcRunning = true;
        const button = vi.spyOn(labyrinthClearRate, 'setPathButtonRunning');

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });

        expect(labyrinthClearRate.pathCalcRunning).toBe(false);
        expect(button).toHaveBeenCalledWith(false);
    });

    test('a new floor forgets the last floor’s room results', () => {
        buildToolbar(4);
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._tileResults = new Map([['0,1', { clearChance: 0.9 }]]);

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });

        expect(labyrinthClearRate._tileResults.size).toBe(0);
    });

    test('a new floor forgets the settled auto-calc fingerprint, so its rooms are not restored from nothing', () => {
        buildToolbar(4);
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._autoCalcFingerprint = 'same-rooms-same-inputs';

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });

        expect(labyrinthClearRate._autoCalcFingerprint).toBeNull();
    });

    test('a new floor redraws an open distribution panel from the cleared results', () => {
        buildToolbar(4);
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._tileResults = new Map([['0,1', { clearChance: 0.9 }]]);
        distributionSpy.refresh.mockClear();
        distributionSpy.refresh.mockImplementationOnce(() => {
            // The panel reads the source when asked, so it must already be cleared
            expect(labyrinthClearRate._tileResults.size).toBe(0);
        });

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });

        expect(distributionSpy.refresh).toHaveBeenCalled();
    });

    test('an update from the floor you are on leaves the count alone', () => {
        const { input } = buildToolbar(4);
        labyrinthClearRate.currentFloor = 3;

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 3, roomData: [[null]] } });

        expect(settings.map.get('labyrinthBeaconCount')).toBe(4);
        expect(input.value).toBe('4');
    });
});

/**
 * The restock helpers shared by the path and beacon planners: which tier a
 * hint prices, and whether it prices the run in view or the next one.
 *
 * Exercised directly against fabricated `supplies` fixtures rather than
 * through a running plan, so the out-of-run case gets real coverage too —
 * `runPathCalculation`/`runBeaconCalculation` can only ever run against a grid
 * on screen, which is a run going, so there is no way to drive them out of a
 * run to check that the buy-now hint still appears there. These methods are
 * exactly what those planners call, so testing them with `runActive: false`
 * is testing the out-of-run path for real, not standing in for it.
 */
describe('the shared restock helpers', () => {
    const suppliesFixture = (overrides) => ({
        torch: 0,
        shroud: 0,
        beacon: 0,
        byTier: { torch: {}, shroud: {}, beacon: {} },
        known: true,
        hrids: SUPPLY_HRIDS,
        inventory: { shroud: 0, beacon: 0, known: true, byTier: { shroud: {}, beacon: {} } },
        ...overrides,
    });

    beforeEach(() => {
        market.loaded = true;
        market.prices = { '/items/basic_shroud': { ask: 1000 }, '/items/expert_shroud': { ask: 5000 } };
    });

    afterEach(() => {
        market.loaded = false;
        market.prices = {};
    });

    test('out of a run, a shortfall is still priced as a buy-now hint', () => {
        const supplies = suppliesFixture({ shroud: 2 });
        const note = labyrinthClearRate.shortfallRestockNote(supplies, 'shroud', 3);
        expect(note).toContain('3×');
        expect(note).toContain('at ask');
    });

    test('the held tier is priced, not the cheapest one', () => {
        const supplies = suppliesFixture({
            shroud: 2,
            byTier: { torch: {}, shroud: { '/items/expert_shroud': 2 }, beacon: {} },
        });
        const note = labyrinthClearRate.shortfallRestockNote(supplies, 'shroud', 3);
        expect(note).toContain('expert shroud');
        expect(note).not.toContain('basic shroud');
    });

    test('with nothing held, the run’s own stock names the tier', () => {
        // The pile in view — the run's stock, mid-run — holds an expert
        // shroud even though the bag underneath it happens to hold none
        const supplies = suppliesFixture({
            shroud: 1,
            byTier: { torch: {}, shroud: { '/items/expert_shroud': 1 }, beacon: {} },
            inventory: { shroud: 0, beacon: 0, known: true, byTier: { shroud: {}, beacon: {} } },
        });
        expect(labyrinthClearRate.preferredSupplyTier(supplies, 'shroud')).toBe('/items/expert_shroud');
    });

    test('with the run empty, the bag still names a preferred tier', () => {
        const supplies = suppliesFixture({
            shroud: 0,
            inventory: {
                shroud: 4,
                beacon: 0,
                known: true,
                byTier: { shroud: { '/items/expert_shroud': 4 }, beacon: {} },
            },
        });
        expect(labyrinthClearRate.preferredSupplyTier(supplies, 'shroud')).toBe('/items/expert_shroud');
    });

    test('nothing indicating a preference falls back to cheapest-per-use', () => {
        const supplies = suppliesFixture({ shroud: 0 });
        expect(labyrinthClearRate.preferredSupplyTier(supplies, 'shroud')).toBeNull();
        const note = labyrinthClearRate.shortfallRestockNote(supplies, 'shroud', 3);
        expect(note).toContain('basic shroud');
    });

    test('mid-run, the next-run note counts the bag toward what is still needed', () => {
        const supplies = suppliesFixture({
            shroud: 0,
            byTier: { torch: {}, shroud: {}, beacon: {} },
            inventory: {
                shroud: 1,
                beacon: 0,
                known: true,
                byTier: { shroud: { '/items/expert_shroud': 1 }, beacon: {} },
            },
        });
        // 4 needed, 1 already in the bag toward the next run: 3 short, priced
        // against the tier the bag holds
        const note = labyrinthClearRate.nextRunRestockNote(supplies, 'shroud', 4, 'shroud');
        expect(note).toContain('3×');
        expect(note).toContain('expert shroud');
    });

    test('mid-run, a bag that already covers the need prices nothing', () => {
        const supplies = suppliesFixture({
            shroud: 0,
            inventory: { shroud: 10, beacon: 0, known: true, byTier: { shroud: {}, beacon: {} } },
        });
        expect(labyrinthClearRate.nextRunRestockNote(supplies, 'shroud', 4, 'shroud')).toBe('');
    });
});

/**
 * The live readout on the attempt bar, driven through the real battle_updated
 * path. The reported symptom — a percentage that "changes wildly till I open
 * the lab room tab" — had two causes, and both are checked here: the room the
 * fight is in was only knowable once a labyrinth_updated message had landed,
 * and the fallback estimate was quoted as a point figure it had not earned.
 */
describe('the live clear chance on the attempt bar', () => {
    const LIVE_SELECTOR = '.mwi-labyrinth-live-combat';

    /** The action bar the game draws for a labyrinth fight */
    function buildActionBar(text = 'Labyrinth - Mimic Lv.245') {
        document.body.innerHTML = '';
        const row = document.createElement('div');
        row.className = 'Header_actionName_x';
        const name = document.createElement('div');
        name.className = 'Header_displayName_x';
        name.textContent = text;
        row.appendChild(name);
        document.body.appendChild(row);
        return row;
    }

    /** One battle_updated tick: fractions of max, and the attack counter */
    const tick = (monsterFraction, playerFraction, atkCounter) => ({
        battleId: 'b1',
        pMap: { 0: { cHP: Math.round(1000 * playerFraction), mHP: 1000, cMP: 500, mMP: 500, atkCounter } },
        mMap: { 0: { cHP: Math.round(2000 * monsterFraction), mHP: 2000 } },
    });

    /** A sparse delta carrying only the player — about a fifth of real ticks do */
    const playerTick = (playerFraction, atkCounter) => ({
        battleId: 'b1',
        pMap: { 0: { cHP: Math.round(1000 * playerFraction), mHP: 1000, cMP: 500, mMP: 500, atkCounter } },
    });

    /** ...and one carrying only the monster */
    const monsterTick = (monsterFraction) => ({
        battleId: 'b1',
        mMap: { 0: { cHP: Math.round(2000 * monsterFraction), mHP: 2000 } },
    });

    const liveText = () => document.querySelector(LIVE_SELECTOR)?.textContent || '';

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 0));
        settings.map.clear();
        atk = 0;
        labyrinthClearRate._fight = null;
        labyrinthClearRate._replay = null;
        labyrinthClearRate._liveCombatDrawnAt = 0;
        labyrinthClearRate._liveNodeMaxWidth = 0;
        labyrinthClearRate._headerReadoutText = {};
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._pathData = null;
    });

    afterEach(() => {
        if (labyrinthClearRate._liveCombatTimeout) {
            clearTimeout(labyrinthClearRate._liveCombatTimeout);
            labyrinthClearRate._liveCombatTimeout = null;
        }
        if (labyrinthClearRate.liveProgressTimeout) {
            clearTimeout(labyrinthClearRate.liveProgressTimeout);
            labyrinthClearRate.liveProgressTimeout = null;
        }
        vi.useRealTimers();
        document.body.innerHTML = '';
        labyrinthClearRate._fight = null;
        labyrinthClearRate._replay = null;
        labyrinthClearRate._liveCombatDrawnAt = 0;
        labyrinthClearRate._liveNodeMaxWidth = 0;
        labyrinthClearRate._headerReadoutText = {};
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._pathData = null;
    });

    /**
     * Advance the fight, drawing a tick a second. The attack counter runs
     * across calls — a counter that went backwards is how a *new* fight is
     * detected, so restarting it would silently begin a fresh attempt.
     */
    let atk = 0;
    function runTicks(fractions) {
        for (const [monsterFraction, playerFraction] of fractions) {
            vi.advanceTimersByTime(1000);
            labyrinthClearRate._liveCombatDrawnAt = 0; // past the once-a-second draw throttle
            labyrinthClearRate.onBattleUpdated(tick(monsterFraction, playerFraction, ++atk));
        }
    }

    test('a fight whose evidence is thin is shown as a band, not a swinging figure', () => {
        buildActionBar();

        // Lumpy damage over the first few seconds: the underlying extrapolation
        // moves a long way between blows, which is exactly what was on screen
        const shown = [];
        const lumpy = [
            [1, 1],
            [0.98, 0.99],
            [0.97, 0.95],
            [0.8, 0.94],
            [0.79, 0.8],
            [0.62, 0.79],
            [0.61, 0.62],
            [0.5, 0.61],
            [0.49, 0.5],
            [0.44, 0.49],
            [0.43, 0.44],
        ];
        for (const step of lumpy) {
            runTicks([step]);
            const text = liveText();
            // Before MIN_ELAPSED_SECONDS the node now holds a placeholder
            // instead of clearing; only quoted chances belong to this check
            expect(text).toBeTruthy();
            if (!text.includes('…')) shown.push(text.replace(/ \|.*$/, ']').trim());
        }

        expect(shown.length).toBeGreaterThan(2);

        // Never a point figure: a chance the fight has not earned is not quoted
        // to the percentage point in either direction
        for (const text of shown) {
            expect(text).toMatch(/^\[Clear \d+–\d+%\?\]$/);
        }

        // And it never jumps. The readings underneath went 82% → 52% → 67% →
        // 52% across those four seconds — a 30-point swing between consecutive
        // ticks — and the display moves by at most one band
        const lows = shown.map((text) => Number(/Clear (\d+)–/.exec(text)[1]));
        for (let i = 1; i < lows.length; i++) {
            expect(Math.abs(lows[i] - lows[i - 1])).toBeLessThanOrEqual(25);
        }
        expect(new Set(shown).size).toBeLessThanOrEqual(2);
    });

    test('the room is identified from the action bar before any labyrinth message lands', () => {
        buildActionBar();
        dataManagerMock.getInitClientData.mockReturnValue({
            combatMonsterDetailMap: { '/monsters/mimic': { name: 'Mimic' } },
        });

        // No roomData and no pathData — the state a page reloaded mid-fight is in
        expect(labyrinthClearRate.roomData).toBeNull();
        expect(labyrinthClearRate.liveRoomContext()).toEqual({
            monsterHrid: '/monsters/mimic',
            roomLevel: 245,
            source: 'header',
        });

        dataManagerMock.getInitClientData.mockReturnValue(null);
    });

    test('the room is told by the running action and the battle, not by English header words', () => {
        buildActionBar('Chimerical Beast 245');
        dataManagerMock.getCurrentActions = vi.fn(() => [
            { actionHrid: '/actions/labyrinth/explore', isDone: false, ordinal: 1 },
        ]);
        dataManagerMock.getActionDetails = vi.fn(() => ({ type: '/action_types/labyrinth' }));
        dataManagerMock.battleData = { monsters: [{ hrid: '/monsters/mimic', maxHitpoints: 100 }] };
        dataManagerMock.getInitClientData.mockReturnValue({
            // The display name here is not what the header says, so only the battle's hrid can match
            combatMonsterDetailMap: { '/monsters/mimic': { name: 'Truhe' } },
        });

        expect(labyrinthClearRate.liveRoomContext()).toEqual({
            monsterHrid: '/monsters/mimic',
            roomLevel: 245,
            source: 'header',
        });

        // A zone running in front of a labyrinth run is not a labyrinth fight, whatever the title says
        dataManagerMock.getCurrentActions = vi.fn(() => [
            { actionHrid: '/actions/combat/fly', isDone: false, ordinal: 1 },
        ]);
        dataManagerMock.getActionDetails = vi.fn(() => ({ type: '/action_types/combat' }));
        expect(labyrinthClearRate.liveRoomContext()).toBeNull();

        delete dataManagerMock.getCurrentActions;
        delete dataManagerMock.getActionDetails;
        delete dataManagerMock.battleData;
        dataManagerMock.getInitClientData.mockReturnValue(null);
    });

    test('once the grid is known it is the authority, not the header', () => {
        buildActionBar('Labyrinth - Mimic Lv.245');
        dataManagerMock.getInitClientData.mockReturnValue({
            combatMonsterDetailMap: { '/monsters/mimic': { name: 'Mimic' } },
        });
        labyrinthClearRate.roomData = [[{ monsterHrid: '/monsters/imp', recommendedLevel: 200 }]];
        labyrinthClearRate._pathData = [{ x: 0, y: 0 }];

        expect(labyrinthClearRate.liveRoomContext()).toEqual({
            monsterHrid: '/monsters/imp',
            roomLevel: 200,
            source: 'grid',
        });

        dataManagerMock.getInitClientData.mockReturnValue(null);
    });

    test('a monster the data has never heard of yields no context rather than a guess', () => {
        buildActionBar('Labyrinth - Something Else Lv.99');
        dataManagerMock.getInitClientData.mockReturnValue({
            combatMonsterDetailMap: { '/monsters/mimic': { name: 'Mimic' } },
        });

        expect(labyrinthClearRate.liveRoomContext()).toBeNull();

        dataManagerMock.getInitClientData.mockReturnValue(null);
    });

    test('a replayed figure replaces the band once one is in hand', () => {
        buildActionBar();
        runTicks([
            [1, 1],
            [0.9, 0.95],
            [0.8, 0.9],
            [0.7, 0.85],
            [0.6, 0.8],
            [0.5, 0.75],
            [0.4, 0.7],
        ]);
        expect(liveText()).toMatch(/Clear \d+–\d+%\?/);

        // What maybeReplayFight stores when a replay of this fight completes
        labyrinthClearRate._replay = {
            clearChance: 0.63,
            trials: 400,
            halfWidth: 0.02,
            at: Date.now(),
            fightStartedAt: labyrinthClearRate._fight.startedAt,
        };
        runTicks([[0.38, 0.68]]);

        expect(liveText()).toContain('Clear ~63%');
    });

    describe('a replay that has landed keeps the header', () => {
        const warmUp = [
            [1, 1],
            [0.9, 0.95],
            [0.8, 0.9],
            [0.7, 0.85],
            [0.6, 0.8],
            [0.5, 0.75],
            [0.4, 0.7],
        ];
        /** Slow, steady losses so a tick never reads as a new fight */
        const slowTicks = (n) => Array.from({ length: n }, (_, i) => [0.4 - (i + 1) * 0.005, 0.7 - (i + 1) * 0.005]);

        /** A replay landing now for the fight on screen, as maybeReplayFight stores it */
        const landReplay = () => {
            labyrinthClearRate._replay = {
                clearChance: 0.63,
                trials: 400,
                halfWidth: 0.02,
                at: Date.now(),
                fightStartedAt: labyrinthClearRate._fight.startedAt,
            };
        };

        let spy;
        beforeEach(() => {
            // The replay is stored by hand; none may start and overwrite it
            spy = vi.spyOn(labyrinthClearRate, 'maybeReplayFight').mockImplementation(() => {});
        });
        afterEach(() => spy.mockRestore());

        test('past the old nine-second age it still reads the replay, not the extrapolation', () => {
            buildActionBar();
            runTicks(warmUp);
            landReplay();

            runTicks(slowTicks(14));

            expect(Date.now() - labyrinthClearRate._replay.at).toBeGreaterThan(9000);
            expect(liveText()).toContain('Clear ~63%');
            expect(document.querySelector(LIVE_SELECTOR).title).toContain('s ago');
        });

        test('past the ceiling it falls back to the extrapolation', () => {
            buildActionBar();
            runTicks(warmUp);
            landReplay();

            runTicks(slowTicks(31));

            expect(liveText()).not.toContain('Clear ~63%');
            expect(liveText()).toMatch(/Clear/);
        });

        test('a slow replay is dated from the fight state it sampled, not from when it landed', async () => {
            spy.mockRestore();
            let finish;
            const sim = vi
                .spyOn(labyrinthClearRate, 'simulateFromHere')
                .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
            try {
                labyrinthClearRate._replay = null;
                labyrinthClearRate._replayRunning = false;
                const sampledAt = Date.now();
                labyrinthClearRate.maybeReplayFight({ startedAt: 123 }, { observedSeconds: 60 });
                vi.advanceTimersByTime(6000);
                finish({ clearChance: 0.63, trials: 400, halfWidth: 0.02 });
                await Promise.resolve();
                await Promise.resolve();

                expect(labyrinthClearRate._replay.at).toBe(sampledAt);
                expect(labyrinthClearRate._replay.landedAt).toBe(sampledAt + 6000);
            } finally {
                sim.mockRestore();
                spy = vi.spyOn(labyrinthClearRate, 'maybeReplayFight').mockImplementation(() => {});
            }
        });

        test('a replay from an earlier fight never shows', () => {
            buildActionBar();
            runTicks(warmUp);
            landReplay();
            labyrinthClearRate._replay.fightStartedAt -= 1;

            runTicks(slowTicks(2));

            expect(liveText()).not.toContain('Clear ~63%');
        });
    });

    test('a figure the room tile simulated is the one the fight is weighed against', async () => {
        const { runLabyrinthSimulation } = await import('../combat-sim/combat-sim-runner.js');
        const adapter = await import('../combat-sim/combat-sim-adapter.js');
        buildActionBar('Labyrinth - Imp Lv.200');
        labyrinthClearRate.roomData = [[{ monsterHrid: '/monsters/imp', recommendedLevel: 200 }]];
        labyrinthClearRate._pathData = [{ x: 0, y: 0 }];
        labyrinthClearRate.combatCache.clear();
        adapter.buildPlayerDTO.mockReturnValue({ equipment: {} });
        adapter.buildGameDataPayload.mockReturnValue({ combatMonsterDetailMap: {} });
        runLabyrinthSimulation.mockResolvedValue({ labyAttemptCount: 1000, encounters: 870, simulatedTime: 1e13 });
        try {
            // The map tile's own path: sim the room, store it
            const tile = await labyrinthClearRate.computeCombatClear('/monsters/imp', 200);
            expect(tile.clearChance).toBe(0.87);

            openFight();
            expect(labyrinthClearRate._fight.prior).toBe(0.87);
            expect(liveText()).toMatch(/Clear [~>]\d+% /);
        } finally {
            adapter.buildPlayerDTO.mockReset();
            adapter.buildGameDataPayload.mockReset();
            runLabyrinthSimulation.mockReset();
            labyrinthClearRate.combatCache.clear();
        }
    });

    test('a fight whose mana the server never sent replays at full, not at NaN', () => {
        // A tick is a sparse delta merged over the last one, so a field never
        // sent is undefined. The health denominator is validated for exactly
        // that reason; the mana one was guarded on health instead, so
        // `cMP / mMP` came out NaN and went straight into the replay.
        buildActionBar();
        const spy = vi.spyOn(labyrinthClearRate, 'maybeReplayFight').mockImplementation(() => {});
        try {
            const dry = (monsterFraction, playerFraction, atkCounter) => ({
                battleId: 'b1',
                pMap: { 0: { cHP: Math.round(1000 * playerFraction), mHP: 1000, atkCounter } },
                mMap: { 0: { cHP: Math.round(2000 * monsterFraction), mHP: 2000 } },
            });
            for (const [m, p] of [
                [1, 1],
                [0.9, 0.95],
                [0.8, 0.9],
                [0.7, 0.85],
                [0.6, 0.8],
                [0.5, 0.75],
                [0.4, 0.7],
            ]) {
                vi.advanceTimersByTime(1000);
                labyrinthClearRate._liveCombatDrawnAt = 0;
                labyrinthClearRate.onBattleUpdated(dry(m, p, ++atk));
            }

            expect(spy).toHaveBeenCalled();
            for (const [, live] of spy.mock.calls) {
                expect(Number.isFinite(live.playerMpFraction)).toBe(true);
                expect(live.playerMpFraction).toBe(1);
            }
        } finally {
            spy.mockRestore();
        }
    });

    /** Full ticks from full health, past MIN_ELAPSED so a chance is quoted */
    function openFight() {
        runTicks([
            [1, 1],
            [0.9, 0.95],
            [0.8, 0.9],
            [0.7, 0.85],
            [0.6, 0.8],
            [0.5, 0.75],
            [0.4, 0.7],
        ]);
    }

    test('a player-only delta keeps the node up, refreshes the stale timer, and retains the monster', () => {
        buildActionBar();
        openFight();
        const node = document.querySelector(LIVE_SELECTOR);
        expect(node).not.toBeNull();

        // Twelve seconds of player-only ticks, each inside the 5s stale window:
        // every one must refresh the timer or the readout expires mid-fight
        for (let i = 1; i <= 3; i++) {
            vi.advanceTimersByTime(4000);
            labyrinthClearRate._liveCombatDrawnAt = 0;
            labyrinthClearRate.onBattleUpdated(playerTick(0.7 - i * 0.05, ++atk));
        }

        expect(document.querySelector(LIVE_SELECTOR)).toBe(node);
        expect(labyrinthClearRate._fight.lastPlayer.cHP).toBe(550);
        // The monster's side carried over from the last tick that had it
        expect(labyrinthClearRate._fight.lastMonster.cHP).toBe(800);
        expect(liveText()).toBeTruthy();
    });

    test('a monster-only delta does the same for the other side', () => {
        buildActionBar();
        openFight();
        const node = document.querySelector(LIVE_SELECTOR);

        for (let i = 1; i <= 3; i++) {
            vi.advanceTimersByTime(4000);
            labyrinthClearRate._liveCombatDrawnAt = 0;
            labyrinthClearRate.onBattleUpdated(monsterTick(0.4 - i * 0.05));
        }

        expect(document.querySelector(LIVE_SELECTOR)).toBe(node);
        expect(labyrinthClearRate._fight.lastMonster.cHP).toBe(500);
        expect(labyrinthClearRate._fight.lastPlayer.cHP).toBe(700);
        expect(liveText()).toBeTruthy();
    });

    test('alternating single-unit deltas update one node in place, with zero removals', () => {
        buildActionBar();
        openFight();
        const node = document.querySelector(LIVE_SELECTOR);
        const removeSpy = vi.spyOn(node, 'remove');

        const texts = new Set([node.textContent]);
        let monsterFraction = 0.4;
        let playerFraction = 0.7;
        for (let i = 0; i < 6; i++) {
            vi.advanceTimersByTime(1000);
            labyrinthClearRate._liveCombatDrawnAt = 0;
            const data =
                i % 2 === 0 ? monsterTick((monsterFraction -= 0.04)) : playerTick((playerFraction -= 0.03), ++atk);
            labyrinthClearRate.onBattleUpdated(data);
            expect(document.querySelectorAll(LIVE_SELECTOR)).toHaveLength(1);
            expect(document.querySelector(LIVE_SELECTOR)).toBe(node);
            texts.add(node.textContent);
        }

        expect(removeSpy).not.toHaveBeenCalled();
        // The text moved (the room clock alone ticks every draw) — in place
        expect(texts.size).toBeGreaterThan(1);
    });

    test('the first seconds show a placeholder in a stable node instead of blinking', () => {
        buildActionBar();
        runTicks([[1, 1]]);
        const node = document.querySelector(LIVE_SELECTOR);
        expect(node).not.toBeNull();
        expect(node.textContent).toContain('Clear …');

        runTicks([
            [0.97, 0.99],
            [0.95, 0.97],
        ]);
        expect(document.querySelectorAll(LIVE_SELECTOR)).toHaveLength(1);
        expect(document.querySelector(LIVE_SELECTOR)).toBe(node);
        expect(node.textContent).toContain('Clear …');
    });

    test('new_battle starts a fresh attempt record without duplicate nodes', () => {
        buildActionBar();
        openFight();
        const oldStart = labyrinthClearRate._fight.startedAt;
        labyrinthClearRate._liveNodeMaxWidth = 57;

        vi.advanceTimersByTime(1000);
        labyrinthClearRate.onNewBattle({
            battleId: 'b1',
            monsters: [{ hrid: '/monsters/mimic', maxHitpoints: 2000, currentHitpoints: 2000 }],
            players: [{ maxHitpoints: 1000, currentHitpoints: 820 }],
        });

        const fight = labyrinthClearRate._fight;
        expect(fight.startedAt).toBeGreaterThan(oldStart);
        expect(fight.caughtStart).toBe(true);
        expect(fight.firstMonsterFraction).toBe(1);
        expect(fight.firstPlayerFraction).toBeCloseTo(0.82, 9);
        // New fight, new monster name: the width ratchet starts over
        expect(labyrinthClearRate._liveNodeMaxWidth).toBe(0);

        // The next tick continues the seeded attempt rather than re-baselining
        runTicks([[0.99, 0.81]]);
        expect(labyrinthClearRate._fight).toBe(fight);
        expect(document.querySelectorAll(LIVE_SELECTOR)).toHaveLength(1);
    });

    test('the width ratchet survives sparse ticks and a header rerender, and resets on the stale boundary', () => {
        buildActionBar();
        openFight();
        // happy-dom measures scrollWidth as 0, so pin a width the fight earned
        labyrinthClearRate._liveNodeMaxWidth = 57;

        vi.advanceTimersByTime(1000);
        labyrinthClearRate._liveCombatDrawnAt = 0;
        labyrinthClearRate.onBattleUpdated(monsterTick(0.38));
        const node = document.querySelector(LIVE_SELECTOR);
        expect(labyrinthClearRate._liveNodeMaxWidth).toBe(57);
        expect(node.style.minWidth).toBe('57px');

        // The game rerender swallows the node mid-throttle; the next tick
        // re-seats it with the text and width it had, without a fresh draw
        const before = node.textContent;
        node.remove();
        vi.advanceTimersByTime(200);
        labyrinthClearRate.onBattleUpdated(monsterTick(0.36));
        const restored = document.querySelector(LIVE_SELECTOR);
        expect(restored).not.toBeNull();
        expect(restored.textContent).toBe(before);
        expect(restored.style.minWidth).toBe('57px');

        // Ticks stopping is a real boundary: readout down, ratchet reset
        vi.advanceTimersByTime(5001);
        expect(document.querySelector(LIVE_SELECTOR)).toBeNull();
        expect(labyrinthClearRate._liveNodeMaxWidth).toBe(0);
    });

    test('a tick with the setting off takes the readout down at once', () => {
        buildActionBar();
        openFight();
        expect(document.querySelector(LIVE_SELECTOR)).not.toBeNull();

        configMock.getSetting.mockReturnValueOnce(false);
        vi.advanceTimersByTime(1000);
        labyrinthClearRate._liveCombatDrawnAt = 0;
        labyrinthClearRate.onBattleUpdated(tick(0.35, 0.65, ++atk));

        expect(document.querySelector(LIVE_SELECTOR)).toBeNull();
    });

    test('the skilling readout lost to a header rerender is restored on the next progress message', () => {
        buildActionBar('Labyrinth - Cheesesmithing');
        const progress = {
            targetLevel: null,
            successRate: 0.8,
            doubleProgressChance: 0.1,
            actionTimeMs: 10000,
            actionCounter: 2,
            currentWorkValue: 30,
            targetWorkValue: 100,
            progressPerAction: 10,
        };

        labyrinthClearRate.refreshLiveProgress(progress);
        const node = document.querySelector('.mwi-labyrinth-live-progress');
        expect(node).not.toBeNull();
        const before = node.textContent;
        expect(before).toContain('Clear');

        // The header rerender wipes the span; the next message — even one the
        // math cannot use — re-seats it with the text it showed
        node.remove();
        labyrinthClearRate.refreshLiveProgress({ ...progress, targetWorkValue: 0 });
        const restored = document.querySelector('.mwi-labyrinth-live-progress');
        expect(restored).not.toBeNull();
        expect(restored.textContent).toBe(before);

        labyrinthClearRate.clearLiveProgress();
    });

    test('ticks of an ordinary fight take the readout down once, then do no clearing work', () => {
        buildActionBar();
        openFight();
        expect(document.querySelector(LIVE_SELECTOR)).not.toBeNull();

        // The run is left for a regular zone: the first tick takes the readout down
        buildActionBar('Twilight Zone');
        const node = document.createElement('span');
        node.className = 'mwi-labyrinth-live-combat';
        document.body.appendChild(node);
        labyrinthClearRate.onBattleUpdated(tick(0.9, 0.9, ++atk));
        expect(document.querySelector(LIVE_SELECTOR)).toBeNull();
        expect(labyrinthClearRate._fight).toBeNull();

        // Every tick after that finds nothing up and searches nothing for it
        const search = vi.spyOn(document, 'querySelectorAll');
        const clear = vi.spyOn(labyrinthClearRate, 'clearLiveCombat');
        try {
            for (let i = 0; i < 10; i++) labyrinthClearRate.onBattleUpdated(tick(0.8, 0.8, ++atk));
            expect(clear).not.toHaveBeenCalled();
            expect(search.mock.calls.filter(([selector]) => selector.includes('live-combat'))).toHaveLength(0);
        } finally {
            search.mockRestore();
            clear.mockRestore();
        }
    });

    test('a readout left up while idle-looking state is cleared is still taken down', () => {
        // A fight opened then the setting's other state zeroed: the placed node alone keeps it from idling
        buildActionBar();
        openFight();
        labyrinthClearRate._fight = null;
        clearTimeout(labyrinthClearRate._liveCombatTimeout);
        labyrinthClearRate._liveCombatTimeout = null;
        labyrinthClearRate._liveCombatDrawnAt = 0;
        labyrinthClearRate._liveNodeMaxWidth = 0;
        labyrinthClearRate._headerReadoutText = {};
        const row = document.querySelector('[class*="Header_displayName"]');
        row.textContent = 'Twilight Zone';
        row.appendChild(Object.assign(document.createElement('span'), { className: 'mwi-labyrinth-live-combat' }));

        labyrinthClearRate.onBattleUpdated(tick(0.8, 0.8, ++atk));
        expect(document.querySelector(LIVE_SELECTOR)).toBeNull();
    });
});

/**
 * The hover preview — "Shadow Archer / Clear Chance 49.5% ±5.1 / …" — that
 * used to survive leaving the labyrinth grid. It hid itself on `mouseleave`
 * only, and a badge that gets torn out of the DOM (React re-rendering the
 * panel, this script's own overlay teardown running, the run itself ending)
 * never fires that event on its way out — nothing does, for a node no longer
 * in the document. It floated over whatever replaced the grid until the page
 * was refreshed.
 *
 * Combat rows, skilling rows and the grid's own corner badges all bind
 * through the one `bindPreview`/`showPreview` pair (`decorateBadge` for the
 * first two, `appendTileBadge` for the third), so the fix — and the tests
 * below — cover all three from one mechanism rather than one apiece.
 */
describe('the hover preview does not outlive its anchor', () => {
    const PREVIEW_ID = 'mwi-labyrinth-preview';
    const skillResult = () => ({
        type: 'skilling',
        skillHrid: '/skills/milking',
        roomLevel: 10,
        clearChance: 0.9,
        expectedSeconds: 5,
    });
    const combatResult = () => ({
        type: 'combat',
        monsterHrid: '/monsters/imp',
        roomLevel: 20,
        clearChance: 0.5,
        expectedSeconds: 12,
    });
    const isShown = () => document.getElementById(PREVIEW_ID)?.style.display === 'block';
    const hover = (el) => el.dispatchEvent(new MouseEvent('mouseenter', { clientX: 10, clientY: 10 }));

    // What this describe block is about is whether the preview outlives its
    // anchor, not whether its content renders correctly — that belongs to
    // renderPreviewContent's own coverage. Stubbing it keeps these fixtures
    // to the handful of fields bindPreview/showPreview actually touch instead
    // of every field the full skilling/combat card formats.
    let renderSpy;
    beforeEach(() => {
        renderSpy = vi.spyOn(labyrinthClearRate, 'renderPreviewContent').mockImplementation((el) => {
            el.textContent = 'preview';
        });
    });

    afterEach(() => {
        renderSpy.mockRestore();
        labyrinthClearRate.hidePreview();
        document.getElementById(PREVIEW_ID)?.remove();
        document.body.innerHTML = '';
    });

    test('a normal hover shows on mouseenter and hides on mouseleave, as before', () => {
        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());

        hover(badge);
        expect(isShown()).toBe(true);

        badge.dispatchEvent(new MouseEvent('mouseleave'));
        expect(isShown()).toBe(false);
    });

    test('a skip-threshold row badge (skilling or combat) orphans cleanly once the watchdog checks', () => {
        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());
        hover(badge);
        expect(isShown()).toBe(true);

        // The panel switched away — the badge is gone, but nothing fired
        // mouseleave to tell the preview that
        badge.remove();
        expect(isShown()).toBe(true);

        labyrinthClearRate._previewWatchdogTick();
        expect(isShown()).toBe(false);
        expect(document.getElementById(PREVIEW_ID).style.display).toBe('none');
    });

    test('the grid tile corner badge — bound from a separate call site — orphans the same way', () => {
        // appendTileBadge binds the preview to the tile cell itself, not a
        // child badge span, which is the second of the two bindPreview sites
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        labyrinthClearRate.bindPreview(cell, combatResult());
        hover(cell);
        expect(isShown()).toBe(true);

        cell.remove();
        labyrinthClearRate._previewWatchdogTick();
        expect(isShown()).toBe(false);
    });

    test('a watchdog tick finding the anchor still connected leaves a live preview alone', () => {
        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());
        hover(badge);

        labyrinthClearRate._previewWatchdogTick();
        expect(isShown()).toBe(true);
    });

    test('the watchdog interval runs only while a preview is showing', () => {
        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());
        expect(labyrinthClearRate._previewWatchdog).toBeNull();

        hover(badge);
        expect(labyrinthClearRate._previewWatchdog).not.toBeNull();

        badge.dispatchEvent(new MouseEvent('mouseleave'));
        expect(labyrinthClearRate._previewWatchdog).toBeNull();
    });

    test('a watchdog tick with no preview showing does nothing (no anchor, no crash)', () => {
        expect(() => labyrinthClearRate._previewWatchdogTick()).not.toThrow();
        expect(isShown()).toBe(false);
    });

    test('injectOverlays hides an orphan-prone preview immediately, ahead of the watchdog', () => {
        // injectOverlays is what actually tears the skip-threshold badges
        // down on every grid rebuild; hiding there means the common case is
        // instant and the watchdog is only ever the fallback
        document.body.innerHTML = '<table><tr><td class="LabyrinthPanel_skipThreshold"></td></tr></table>';
        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());
        hover(badge);
        expect(isShown()).toBe(true);

        labyrinthClearRate.injectOverlays();
        expect(isShown()).toBe(false);
    });

    test('onLabyrinthUpdated hides a stale preview even when the message carries no roomData', () => {
        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());
        hover(badge);
        expect(isShown()).toBe(true);

        // A run ending is exactly the kind of update that carries no grid —
        // injectOverlays is never reached, so this has to be the one that hides it
        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: null });
        expect(isShown()).toBe(false);

        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate.roomData = null;
    });

    test('the room-distribution source reports no floor once the game ends a run with an empty grid', () => {
        labyrinthClearRate.currentFloor = 4;
        labyrinthClearRate.roomData = [[null]];
        // Its timer would outlive the test, and a later test's Path press would queue behind it
        const autoCalc = vi.spyOn(labyrinthClearRate, 'scheduleAutoTileCalc').mockImplementation(() => {});

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { isActive: false, currentFloor: 4, roomData: [] } });
        autoCalc.mockRestore();
        expect(labyrinthClearRate.roomDistributionFloor()).toBeNull();

        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate.roomData = null;
    });

    test('the room-distribution source reports no floor once a run ends without roomData', () => {
        labyrinthClearRate.currentFloor = 4;
        labyrinthClearRate.roomData = [[null]];
        expect(labyrinthClearRate.roomDistributionFloor()).toMatchObject({ floor: 4, rooms: [[null]] });

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: null });
        expect(labyrinthClearRate.roomDistributionFloor()).toBeNull();

        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate.roomData = null;
    });

    test('scrolling hides an open preview', () => {
        labyrinthClearRate._previewScrollHandler = () => labyrinthClearRate.hidePreview();
        window.addEventListener('scroll', labyrinthClearRate._previewScrollHandler, { capture: true, passive: true });

        const badge = document.createElement('span');
        document.body.appendChild(badge);
        labyrinthClearRate.bindPreview(badge, skillResult());
        hover(badge);
        expect(isShown()).toBe(true);

        window.dispatchEvent(new Event('scroll'));
        expect(isShown()).toBe(false);

        window.removeEventListener('scroll', labyrinthClearRate._previewScrollHandler, { capture: true });
        labyrinthClearRate._previewScrollHandler = null;
    });
});

/**
 * Re-planning a route on a floor that has moved on.
 *
 * From a live run: "fix pathing in cases where I have already shrouded the path
 * and click path again". A shroud clears its room outright, so a room that was
 * "Shroud" a moment ago is now just floor — but the planner classified the
 * board when the button went down and then spent seconds running fight sims,
 * and drew its answer against that snapshot. Pressing Path again during a run
 * that keeps moving reproduces it, which is exactly when anyone would press it.
 */
describe('re-planning a route after shrouds have been spent', () => {
    /** A 4x4 floor, its grid, and the toolbar the planner writes to */
    function buildBoard(rooms, unknownMode = 'clearable') {
        document.body.innerHTML = '';
        const parent = document.createElement('div');
        for (let i = 0; i < rooms.length; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);

        const status = document.createElement('span');
        status.className = 'mwi-labyrinth-tile-controls-status';
        document.body.appendChild(status);

        const mode = document.createElement('select');
        mode.className = 'mwi-labyrinth-tile-controls-path-unknown';
        for (const value of ['clearable', 'shroud', 'avoid']) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            mode.appendChild(option);
        }
        mode.value = unknownMode;
        document.body.appendChild(mode);

        labyrinthClearRate.roomData = [rooms.slice(0, 4), rooms.slice(4, 8), rooms.slice(8, 12), rooms.slice(12, 16)];
        labyrinthClearRate.currentFloor = 5;
        return { status, parent };
    }

    /** What each room ended up marked as: '', 'walk', 'Shroud', '?', '⚑'… */
    const marks = (parent) =>
        [...parent.children].map((cell) => {
            const overlay = cell.querySelector('.mwi-labyrinth-path-overlay');
            if (!overlay) return '';
            return overlay.dataset.approach ? 'walk' : overlay.textContent || 'route';
        });

    /** A revealed fight the sims judge unbeatable, so the route must shroud it */
    const fight = () => ({
        roomType: '/labyrinth_room_types/combat',
        monsterHrid: '/monsters/gobo',
        recommendedLevel: 100,
    });

    /** What the server sends for a room a shroud has cleared: stripped bare */
    const shrouded = () => ({ isCleared: true });

    /** A fully revealed floor of unbeatable fights, entrance cleared, exit at the corner */
    const unbeatableFloor = () => {
        const rooms = new Array(16).fill(null).map(() => fight());
        rooms[0] = { isCleared: true };
        rooms[15] = { roomType: '/labyrinth_room_types/descend' };
        return rooms;
    };

    beforeEach(() => {
        settings.map.clear();
        bag.items = null;
        // The fights below are meant to be *judged and lost*, not left
        // unsimmable. This harness carries no loadout snapshots, so a real sim
        // reports `failed` — which is "not simmable yet", a room the planner
        // leaves unjudged rather than one it shrouds. A cached 0% result is what
        // it would have got from a sim that actually ran, so the tests are about
        // re-planning rather than about a sim that never started.
        labyrinthClearRate.combatCache.set(
            labyrinthClearRate.buildCombatCacheKey(
                '/monsters/gobo',
                100,
                null,
                labyrinthClearRate.getSimPrecisionPct()
            ),
            { clearChance: 0, winRate: 0, expectedSeconds: Infinity, trials: 400, hitTarget: true }
        );
    });

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        bag.items = null;
    });

    test('a second press on an unchanged board plans exactly what the first did', async () => {
        const { status, parent } = buildBoard(unbeatableFloor());

        await labyrinthClearRate.runPathCalculation();
        const first = { text: status.textContent, marks: marks(parent) };

        await labyrinthClearRate.runPathCalculation();

        expect(status.textContent).toBe(first.text);
        expect(marks(parent)).toEqual(first.marks);
        // …and it is the right plan: six rooms to the corner, five of them
        // fights it cannot win, the exit itself free to walk into
        expect(first.text).toBe('Path: 6 rooms · 5 shrouds · 0 chests');
    });

    test('a room already judged 0% is read from the cache, not simmed again, and plans the same route', async () => {
        const { status } = buildBoard(unbeatableFloor());
        // computeCombatClear is what would sim it; the cached 0% from beforeEach must answer first
        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear');

        await labyrinthClearRate.runPathCalculation();
        const simmed = spy.mock.calls.length;
        spy.mockRestore();

        expect(simmed).toBe(0);
        expect(status.textContent).toBe('Path: 6 rooms · 5 shrouds · 0 chests');
    });

    test('a fight the sims could not run is unjudged, not a 0% clear', async () => {
        // Press Path before the loadout snapshots are back from storage and
        // every combat sim reports `failed`. Filing that as a 0% clear chance
        // puts every room below the threshold, so the plan demands five shrouds
        // for a floor it has learned nothing about — and says nothing about why.
        // (One sim covers all fifteen rooms: they are the same monster at the
        // same level, and the queue is keyed on that.)
        const { status, parent } = buildBoard(unbeatableFloor());
        labyrinthClearRate.combatCache.clear(); // nothing judged yet
        gear.ready = false;
        try {
            await labyrinthClearRate.runPathCalculation();

            expect(status.textContent).toContain('0 shrouds');
            expect(status.textContent).toContain('1 fight could not be simmed');
            expect(marks(parent)).not.toContain('Shroud');
        } finally {
            gear.ready = true;
        }
    });

    test('a Path whose sim was cancelled stops instead of drawing a route', async () => {
        const { status, parent } = buildBoard(unbeatableFloor());
        labyrinthClearRate.combatCache.clear();
        const sim = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockResolvedValue({ failed: true, cancelled: true });
        try {
            await labyrinthClearRate.runPathCalculation();
            expect(sim).toHaveBeenCalledTimes(1);
            expect(status.textContent).toBe('Path cancelled');
            expect(marks(parent).join('')).toBe('');
            expect(labyrinthClearRate.pathCalcRunning).toBe(false);
        } finally {
            sim.mockRestore();
        }
    });

    test('a Path started on an earlier floor does not paint the new floor', async () => {
        const { status, parent } = buildBoard(unbeatableFloor());
        labyrinthClearRate.combatCache.clear();
        let release;
        const sim = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        try {
            const running = labyrinthClearRate.runPathCalculation();
            // The floor changes (same grid size) while the sim is out
            labyrinthClearRate._tileGen = (labyrinthClearRate._tileGen || 0) + 1;
            release({ clearChance: 0, winRate: 0, expectedSeconds: Infinity, trials: 400, hitTarget: true });
            await running;
            expect(status.textContent).toContain('floor changed');
            expect(marks(parent).join('')).toBe('');
            expect(labyrinthClearRate.pathCalcRunning).toBe(false);
        } finally {
            sim.mockRestore();
        }
    });

    test('an ended Path does not clear the running flag of a newer run', async () => {
        buildBoard(unbeatableFloor());
        labyrinthClearRate.combatCache.clear();
        let release;
        const sim = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        try {
            const old = labyrinthClearRate.runPathCalculation();
            // A newer run took over (as after a teardown and re-enable)
            labyrinthClearRate._pathRunId += 1;
            release({ failed: true, cancelled: true });
            await old;
            expect(labyrinthClearRate.pathCalcRunning).toBe(true);
        } finally {
            labyrinthClearRate.pathCalcRunning = false;
            sim.mockRestore();
        }
    });

    test('rooms already shrouded are not planned to be shrouded again', async () => {
        const { status, parent } = buildBoard(unbeatableFloor());

        await labyrinthClearRate.runPathCalculation();
        expect(status.textContent).toBe('Path: 6 rooms · 5 shrouds · 0 chests');
        expect(marks(parent)[1]).toBe('Shroud');
        expect(marks(parent)[2]).toBe('Shroud');

        // The player spends two shrouds on the rooms it marked; the server
        // sends those rooms back cleared and stripped of everything else
        labyrinthClearRate.roomData[0][1] = shrouded();
        labyrinthClearRate.roomData[0][2] = shrouded();

        await labyrinthClearRate.runPathCalculation();

        // Not planned for again — and now drawn as ground to walk over, which
        // is what they have become
        expect(status.textContent).toBe('Path: 4 rooms (+2 walked) · 3 shrouds · 0 chests');
        expect(marks(parent)[1]).toBe('walk');
        expect(marks(parent)[2]).toBe('walk');
    });

    test('a shroud spent while the sims are still running is not planned for either', async () => {
        // Sims that are still running: nothing cached for the fight
        labyrinthClearRate.combatCache.clear();
        const { status, parent } = buildBoard(unbeatableFloor());

        // The run does not stop for the sims: the player shrouds the first two
        // rooms of the route while the fights are still being simulated
        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            labyrinthClearRate.roomData[0][1] = shrouded();
            labyrinthClearRate.roomData[0][2] = shrouded();
            return { clearChance: 0, failed: false };
        });

        await labyrinthClearRate.runPathCalculation();
        spy.mockRestore();

        // The answer is about the floor as it stands, not as it was when the
        // button went down — no "Shroud" over a room already shrouded
        expect(status.textContent).toBe('Path: 4 rooms (+2 walked) · 3 shrouds · 0 chests');
        expect(marks(parent)[1]).toBe('walk');
        expect(marks(parent)[2]).toBe('walk');
    });

    test('a room revealed mid-sim is costed like any other room nothing is known about', async () => {
        // Pessimistic ? mode: an unrevealed room on the route costs a shroud
        const rooms = unbeatableFloor();
        rooms[1] = null; // still dark when the button goes down
        const { status, parent } = buildBoard(rooms, 'shroud');

        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            // It comes into view mid-sim — a fight nothing else on the floor
            // shares, so no sim of this pass has anything to say about it
            labyrinthClearRate.roomData[0][1] = {
                roomType: '/labyrinth_room_types/combat',
                monsterHrid: '/monsters/latecomer',
                recommendedLevel: 150,
            };
            return { clearChance: 0, failed: false };
        });

        await labyrinthClearRate.runPathCalculation();
        spy.mockRestore();

        // Being looked at is not the same as being judged: it keeps the same
        // posture it had while it was dark rather than turning free
        expect(marks(parent)[1]).toBe('Shroud?');
        expect(status.textContent).toContain('6 rooms');
        expect(status.textContent).toContain('5 shrouds');
    });

    test('a floor that changes shape mid-sim is refused rather than drawn stale', async () => {
        // Sims that are still running: nothing cached for the fight
        labyrinthClearRate.combatCache.clear();
        const { status } = buildBoard(unbeatableFloor());

        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            // The next floor: a different grid entirely
            labyrinthClearRate.roomData = [
                [null, null, null],
                [null, null, null],
                [null, null, null],
            ];
            return { clearChance: 0, failed: false };
        });

        await labyrinthClearRate.runPathCalculation();
        spy.mockRestore();

        expect(status.textContent).toContain('press Path again');
    });

    test('the rooms between the entrance and the plan are lit as ground to walk, not work to do', async () => {
        // The first three rooms are behind us; the plan starts at the frontier
        const rooms = unbeatableFloor();
        for (const i of [1, 2, 3]) rooms[i] = shrouded();
        const { status, parent } = buildBoard(rooms);

        await labyrinthClearRate.runPathCalculation();

        // Three rooms of work, three of walking, and the walking is counted
        // beside the plan rather than inside it — it costs nothing
        expect(status.textContent).toBe('Path: 3 rooms (+3 walked) · 2 shrouds · 0 chests');
        expect(marks(parent).slice(0, 4)).toEqual(['', 'walk', 'walk', 'walk']);
        expect(marks(parent)[7]).toBe('Shroud');

        // …and it reads as the same highlight turned down: dashed, faded, and
        // carrying no instruction of its own
        const approach = parent.children[1].querySelector('.mwi-labyrinth-path-overlay');
        expect(approach.getAttribute('style')).toContain('dashed');
        expect(approach.textContent).toBe('');
        expect(parent.children[7].querySelector('.mwi-labyrinth-path-overlay').getAttribute('style')).toContain(
            'solid'
        );
    });

    test('the walk starts from the room the player is standing in when the game says', async () => {
        const rooms = unbeatableFloor();
        for (const i of [1, 2, 3]) rooms[i] = shrouded();
        const { status } = buildBoard(rooms);
        // The path head is the room being run — here, the far end of the
        // cleared stretch, so there is nothing left to walk
        labyrinthClearRate._pathData = JSON.stringify([{ x: 3, y: 0 }]);

        await labyrinthClearRate.runPathCalculation();
        labyrinthClearRate._pathData = null;

        expect(status.textContent).toBe('Path: 3 rooms · 2 shrouds · 0 chests');
    });

    test('clearing progress does not rub out the walk it just created', async () => {
        const rooms = unbeatableFloor();
        for (const i of [1, 2]) rooms[i] = shrouded();
        const { parent } = buildBoard(rooms);

        await labyrinthClearRate.runPathCalculation();
        expect(marks(parent)[1]).toBe('walk');

        // Every approach room is a cleared room, and the pruner exists to strip
        // the plan off rooms that have been cleared since it was drawn
        labyrinthClearRate.pruneClearedPathOverlays();

        expect(marks(parent)[1]).toBe('walk');
        expect(marks(parent)[2]).toBe('walk');
    });

    test('the beacon planner counts a shrouded room as revealed, and plans no coverage over it', () => {
        const rooms = new Array(16).fill(null);
        rooms[0] = { isCleared: true };
        for (const i of [1, 2, 5, 6]) rooms[i] = shrouded();
        const { parent } = buildBoard(rooms);

        labyrinthClearRate.runBeaconCalculation();

        // Coverage is only ever planned over rooms still in the dark — a room a
        // shroud cleared is one of the ones already seen
        for (const i of [0, 1, 2, 5, 6]) {
            expect(parent.children[i].querySelector('.mwi-labyrinth-beacon-overlay')).toBeNull();
        }
        expect(document.querySelectorAll('.mwi-labyrinth-beacon-overlay').length).toBeGreaterThan(0);
    });
});

/**
 * Reported live: a Lv.206 woodcutting tile's badge read "5% 999+" while the
 * Path routed straight through it at Clear ≥ 15 and only shrouded it from
 * Clear ≥ 16. Both figures come out of the same arithmetic; the badge was the
 * floor pass's result from before something it depends on changed, and the
 * Path scored the room afresh. The numbers below are the tooltip's: level 131,
 * work power 174.57 → 174 (12 progress units for the room's 2,060), 20%
 * success, 20% double progress, 28 actions in two minutes — 4.8%. Raise
 * efficiency so work power clears 206 and the room needs 10 units: 15.3%.
 */
describe('a skilling tile badge and the Path quote one clear chance', () => {
    const WOODCUTTING = '/skills/woodcutting';
    const metricsAt = (efficiencyBonus) => ({
        skillLevelBonus: 0,
        efficiencyBonus,
        actionSpeedBonus: 1.358,
        // Holds the success chance at 20% this far under the room: 0.7 × (0.25 + 1/28)
        successBonus: 1 / 28,
        doubleProgressBonus: 0.2,
        gatheringBonus: 0,
        experienceBonus: 0,
    });
    const SLOW = metricsAt(174.57 / 131 - 1); // 12 units → 4.8%
    const FAST = metricsAt(0.58); // 10 units → 15.3%

    let current;
    let metricsSpy;

    /** Entrance, the woodcutting room, the exit: the only way out is through it */
    function buildBoard(thresholdPct) {
        document.body.innerHTML = '';
        const parent = document.createElement('div');
        for (let i = 0; i < 3; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        const status = document.createElement('span');
        status.className = 'mwi-labyrinth-tile-controls-status';
        document.body.appendChild(status);
        const threshold = document.createElement('input');
        threshold.className = 'mwi-labyrinth-tile-controls-path-threshold';
        threshold.value = String(thresholdPct);
        document.body.appendChild(threshold);
        labyrinthClearRate.roomData = [
            [
                { isCleared: true },
                { roomType: '/labyrinth_room_types/skilling', skillHrid: WOODCUTTING, recommendedLevel: 206 },
                { roomType: '/labyrinth_room_types/descend' },
            ],
        ];
        labyrinthClearRate.currentFloor = 5;
        return { parent, threshold };
    }

    const room = (parent) => parent.children[1];
    const badgePct = (parent) => room(parent).querySelector('.mwi-labyrinth-tile-badge')?.firstChild?.textContent;
    const pathMark = (parent) => {
        const overlay = room(parent).querySelector('.mwi-labyrinth-path-overlay');
        if (!overlay) return '';
        return overlay.textContent || 'route';
    };

    beforeEach(() => {
        settings.map.clear();
        dataManagerMock.getSkills.mockReturnValue([{ skillHrid: WOODCUTTING, level: 131 }]);
        metricsSpy = vi.spyOn(labyrinthClearRate, 'getSkillingMetrics').mockImplementation(() => ({ ...current }));
        labyrinthClearRate.calculatedTileKeys?.clear();
        labyrinthClearRate._calculatedTileInputs?.clear();
        labyrinthClearRate._tileResults?.clear();
    });

    afterEach(() => {
        metricsSpy.mockRestore();
        dataManagerMock.getSkills.mockReturnValue([]);
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._tileResults?.clear();
    });

    test('the figures the tooltip showed are the 5% the badge drew', () => {
        current = SLOW;
        const result = labyrinthClearRate.computeSkillingClear(WOODCUTTING, 206);
        expect(result.progressPerSuccess).toBe(174);
        expect(result.successChance).toBeCloseTo(0.2, 10);
        expect(result.attempts).toBe(28);
        expect(result.clearChance).toBeCloseTo(0.0483, 4);
        current = FAST;
        expect(labyrinthClearRate.computeSkillingClear(WOODCUTTING, 206).clearChance).toBeCloseTo(0.1525, 4);
    });

    test('a badge drawn before the room got easier is redrawn at the figure the Path routes on', async () => {
        current = SLOW;
        const { parent, threshold } = buildBoard(15);
        await labyrinthClearRate.runTileCalculation();
        expect(badgePct(parent)).toBe('5%');

        current = FAST;
        await labyrinthClearRate.runPathCalculation();
        // The Path routes through it at Clear ≥ 15 — and the badge now says why
        expect(pathMark(parent)).toBe('route');
        expect(badgePct(parent)).toBe('15%');

        threshold.value = '16';
        await labyrinthClearRate.runPathCalculation();
        expect(pathMark(parent)).toBe('Shroud');
        expect(badgePct(parent)).toBe('15%');
    });

    test('an input change during the awaited combat sims leaves no stale badge', async () => {
        current = SLOW;
        const { parent } = buildBoard(15);
        // A fight behind the woodcutting room, so the Path awaits a sim
        const extra = document.createElement('div');
        extra.className = 'LabyrinthPanel_roomCell_abc';
        parent.appendChild(extra);
        labyrinthClearRate.roomData[0].splice(2, 0, {
            roomType: '/labyrinth_room_types/combat',
            monsterHrid: '/monsters/gobo',
            recommendedLevel: 100,
        });
        const simSpy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            // A buff lands while the sim runs
            current = FAST;
            return { clearChance: 0.5 };
        });
        try {
            await labyrinthClearRate.runTileCalculation();
            expect(badgePct(parent)).toBe('5%');
            current = SLOW;

            await labyrinthClearRate.runPathCalculation();

            expect(simSpy).toHaveBeenCalled();
            expect(badgePct(parent)).toBe('15%');
            // The signature recorded beside the badge is the one it was drawn under
            const recorded = labyrinthClearRate._calculatedTileInputs.get('1,0');
            const flat = labyrinthClearRate.roomData.flat();
            const live = labyrinthClearRate._tileInputsReader()(flat[1], 206);
            expect(recorded.inputs).toBe(live);
        } finally {
            simSpy.mockRestore();
        }
    });

    test('a badge drawn before the room got harder is redrawn, and Clear ≥ 15 shrouds it', async () => {
        current = FAST;
        const { parent } = buildBoard(15);
        await labyrinthClearRate.runTileCalculation();
        expect(badgePct(parent)).toBe('15%');

        current = SLOW;
        await labyrinthClearRate.runPathCalculation();
        expect(badgePct(parent)).toBe('5%');
        expect(pathMark(parent)).toBe('Shroud');
    });

    test('Path puts the chance on a fight it judged, redraws one a newer sim replaced, and skips one that went stale', async () => {
        current = FAST;
        const { parent } = buildBoard(15);
        const fight = (level) => ({
            roomType: '/labyrinth_room_types/combat',
            monsterHrid: '/monsters/mimic',
            recommendedLevel: level,
        });
        labyrinthClearRate.roomData[0][1] = fight(229);
        let inputs = 'build A';
        const reader = vi.spyOn(labyrinthClearRate, '_tileInputsReader').mockImplementation(() => () => inputs);
        const peek = vi.spyOn(labyrinthClearRate, 'peekCombatClear').mockReturnValue(null);
        let chance = 0.03;
        let during = () => {};
        const sim = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            during();
            return { clearChance: chance, expectedSeconds: 90 };
        });
        try {
            // No Calc first: the red tag and the reason for it come together
            await labyrinthClearRate.runPathCalculation();
            expect(pathMark(parent)).toBe('Shroud');
            expect(badgePct(parent)).toBe('3%');

            // A repaint wiped it: the same result goes back
            room(parent).querySelector('.mwi-labyrinth-tile-badge').remove();
            await labyrinthClearRate.runPathCalculation();
            expect(badgePct(parent)).toBe('3%');

            // An uncapped sim replaced the cached result, inputs unchanged: the badge follows the plan
            peek.mockReturnValue({ clearChance: 0.2, expectedSeconds: 80 });
            await labyrinthClearRate.runPathCalculation();
            expect(pathMark(parent)).toBe('route');
            expect(badgePct(parent)).toBe('20%');
            peek.mockReturnValue(null);

            // New gear: the new chance. Gear changed mid-sim: the result is for the old gear, so it is not drawn
            inputs = 'build B';
            chance = 0.04;
            await labyrinthClearRate.runPathCalculation();
            expect(badgePct(parent)).toBe('4%');
            chance = 0.9;
            inputs = 'build C';
            during = () => (inputs = 'build D');
            await labyrinthClearRate.runPathCalculation();
            expect(badgePct(parent)).toBe('4%');
        } finally {
            for (const spy of [reader, peek, sim]) spy.mockRestore();
        }
    });

    test('the Shroud step plan starts at the shroud nearest you, not the one beside the exit', async () => {
        current = SLOW;
        const { parent } = buildBoard(15);
        // Three woodcutting rooms in a row between the entrance and the exit, each needing a shroud
        const wood = { roomType: '/labyrinth_room_types/skilling', skillHrid: WOODCUTTING, recommendedLevel: 206 };
        for (let i = 0; i < 2; i++) {
            const extra = document.createElement('div');
            extra.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(extra);
            labyrinthClearRate.roomData[0].splice(1, 0, { ...wood });
        }

        await labyrinthClearRate.runPathCalculation();

        expect(labyrinthClearRate._shroudStepPlan.targets.map((t) => t.idx)).toEqual([1, 2, 3]);
        // The route the Route step queues ends at the exit
        expect(labyrinthClearRate._shroudStepPlan.route.at(-1)).toBe(4);
        // A room re-judged later joins in the same walking order
        labyrinthClearRate.amendShroudStepPlan(2, false);
        labyrinthClearRate.amendShroudStepPlan(2, true);
        expect(labyrinthClearRate._shroudStepPlan.targets.map((t) => t.idx)).toEqual([1, 2, 3]);
    });
});

/**
 * Reported live: with Auto-calc on, a floor sat for a day, a gathering buff
 * started, and a woodcutting room's badge stayed at 5% until Recompute gave 16%
 * (what the Path used). Nothing scheduled an auto pass when a buff changed, so
 * the badge kept the figure of the pass that drew it.
 */
describe('a buff change re-runs the auto pass for the tiles it affects', () => {
    const WOODCUTTING = '/skills/woodcutting';
    const metricsAt = (efficiencyBonus) => ({
        skillLevelBonus: 0,
        efficiencyBonus,
        actionSpeedBonus: 1.358,
        // Holds the success chance at 20% this far under the room: 0.7 × (0.25 + 1/28)
        successBonus: 1 / 28,
        doubleProgressBonus: 0.2,
        gatheringBonus: 0,
        experienceBonus: 0,
    });
    const SLOW = metricsAt(174.57 / 131 - 1); // 4.8%
    const FAST = metricsAt(0.58); // 15.3%

    let current;
    let metricsSpy;
    let parent;

    const setAutoCalc = (on) =>
        configMock.getSetting.mockImplementation((key) => (key === 'labyrinthAutoCalcTiles' ? on : key !== 'x'));
    const badgePct = () => parent.children[1].querySelector('.mwi-labyrinth-tile-badge')?.firstChild?.textContent;
    test('a slot row through items_updated redraws what reads the worn gear, until disable', () => {
        const redraw = vi.spyOn(labyrinthClearRate, '_onBuffInputsChanged').mockImplementation(async () => {});
        onTestFinished(() => {
            redraw.mockRestore();
            worn.map.clear();
        });
        const handler = labyrinthClearRate._wornGearHandler;
        expect(dataManagerMock.on).toHaveBeenCalledWith('items_updated', handler);

        const neck = { itemLocationHrid: '/item_locations/neck', itemHrid: '/items/necklace_of_speed' };
        worn.map.set(neck.itemLocationHrid, neck);
        handler({ endCharacterItems: [neck] });
        expect(redraw).toHaveBeenCalledTimes(1);

        dataManagerMock.off.mockClear();
        labyrinthClearRate.disable();
        expect(dataManagerMock.off).toHaveBeenCalledWith('items_updated', handler);
    });

    /** The handler initialize() registered for an event */
    const handlerFor = (event) => {
        const calls = dataManagerMock.on.mock.calls.filter((c) => c[0] === event);
        return calls[calls.length - 1][1];
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        settings.map.clear();
        dataManagerMock.on.mockClear();
        dataManagerMock.getSkills.mockReturnValue([{ skillHrid: WOODCUTTING, level: 131 }]);
        current = SLOW;
        metricsSpy = vi.spyOn(labyrinthClearRate, 'getSkillingMetrics').mockImplementation(() => ({ ...current }));
        labyrinthClearRate.calculatedTileKeys?.clear();
        labyrinthClearRate._calculatedTileInputs?.clear();
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate._autoCalcFingerprint = null;
        setAutoCalc(true);
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();
        await vi.advanceTimersByTimeAsync(2000);

        document.body.innerHTML = '';
        parent = document.createElement('div');
        for (let i = 0; i < 3; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [
                { isCleared: true },
                { roomType: '/labyrinth_room_types/skilling', skillHrid: WOODCUTTING, recommendedLevel: 206 },
                { roomType: '/labyrinth_room_types/descend' },
            ],
        ];
        labyrinthClearRate.currentFloor = 5;
    });

    afterEach(() => {
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.disable();
        labyrinthClearRate.isInitialized = false;
        metricsSpy.mockRestore();
        dataManagerMock.getSkills.mockReturnValue([]);
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._tileResults?.clear();
        configMock.getSetting.mockImplementation(() => true);
        vi.useRealTimers();
    });

    test('a house or buff change clears combat sims cached under the old build, Auto-calc on or off', () => {
        const invalidate = vi.spyOn(labyrinthClearRate, '_invalidateIfInputsChanged');
        handlerFor('house_rooms_updated')();
        expect(invalidate).toHaveBeenCalledTimes(1);
        setAutoCalc(false);
        handlerFor('house_rooms_updated')();
        expect(invalidate).toHaveBeenCalledTimes(2);
        invalidate.mockRestore();
    });

    test('initialize listens for the buff and skill events, and not for teas', () => {
        for (const event of [
            'community_buffs_updated',
            'guild_buffs_updated',
            'house_rooms_updated',
            'skills_updated',
            'abilities_updated',
            'combat_triggers_updated',
            'all_combat_triggers_updated',
            'action_completed',
        ]) {
            expect(typeof handlerFor(event)).toBe('function');
        }
        const events = dataManagerMock.on.mock.calls.map((c) => c[0]);
        expect(events).not.toContain('consumables_updated');
        expect(events).not.toContain('consumable_buffs_updated');
    });

    test('Auto-calc on: a buff change redraws the skilling badge at the new figure', async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        expect(badgePct()).toBe('5%');

        current = FAST;
        handlerFor('community_buffs_updated')({});
        await vi.advanceTimersByTimeAsync(900);

        expect(badgePct()).toBe('15%');
    });

    test('only the tile whose inputs changed is re-scored', async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        const scored = vi.spyOn(labyrinthClearRate, 'computeSkillingRoomClear');

        // Nothing the badge depends on changed: the pass scores no tile
        handlerFor('community_buffs_updated')({});
        await vi.advanceTimersByTimeAsync(900);
        expect(scored).not.toHaveBeenCalled();

        current = FAST;
        handlerFor('community_buffs_updated')({});
        await vi.advanceTimersByTimeAsync(900);
        expect(scored).toHaveBeenCalledTimes(1);
        scored.mockRestore();
    });

    test('Auto-calc off: a buff change runs nothing', async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        setAutoCalc(false);
        const run = vi.spyOn(labyrinthClearRate, 'runTileCalculation');

        current = FAST;
        handlerFor('community_buffs_updated')({});
        await vi.advanceTimersByTimeAsync(5000);

        expect(run).not.toHaveBeenCalled();
        expect(badgePct()).toBe('5%');
        run.mockRestore();
    });

    test('a level-up arriving on action_completed re-scores the tile', async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        expect(badgePct()).toBe('5%');

        // The game's skilling path updates the skill list and emits only
        // `action_completed`, never `skills_updated`
        dataManagerMock.getSkills.mockReturnValue([{ skillHrid: WOODCUTTING, level: 132 }]);
        handlerFor('action_completed')({});
        await vi.advanceTimersByTimeAsync(900);

        expect(badgePct()).toBe('6%');
    });

    test('action_completed with no level change schedules nothing', async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        const run = vi.spyOn(labyrinthClearRate, 'runTileCalculation');
        const schedule = vi.spyOn(labyrinthClearRate, 'scheduleAutoTileCalc');

        for (let i = 0; i < 5; i++) {
            handlerFor('action_completed')({});
            await vi.advanceTimersByTimeAsync(1000);
        }

        expect(schedule).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        run.mockRestore();
        schedule.mockRestore();
    });

    test('a burst of events makes one pass', async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        const run = vi.spyOn(labyrinthClearRate, 'runTileCalculation');

        current = FAST;
        for (let i = 0; i < 5; i++) {
            handlerFor('community_buffs_updated')({});
            handlerFor('guild_buffs_updated')({});
            handlerFor('skills_updated')({});
            await vi.advanceTimersByTimeAsync(100);
        }
        await vi.advanceTimersByTimeAsync(2000);

        expect(run).toHaveBeenCalledTimes(1);
        run.mockRestore();
    });

    test('disable() removes the listeners', () => {
        const handler = handlerFor('community_buffs_updated');
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.disable();
        expect(dataManagerMock.off).toHaveBeenCalledWith('community_buffs_updated', handler);
        expect(dataManagerMock.off).toHaveBeenCalledWith('skills_updated', handler);
        expect(dataManagerMock.off).toHaveBeenCalledWith('action_completed', handlerFor('action_completed'));
    });
});

describe('recomputeCombatSims clears every cached sim before re-running', () => {
    test('empties both cache layers and re-runs the tile calc', async () => {
        labyrinthClearRate.combatCache.set('imp:200:1:1pp:', { clearChance: 0.5 });
        labyrinthClearRate._combatCacheMeta.set('imp:200:1:1pp:', { computedAt: 1, snapshotFingerprint: 'x' });
        const runSpy = vi.spyOn(labyrinthClearRate, 'runTileCalculation').mockResolvedValue(undefined);

        await labyrinthClearRate.recomputeCombatSims();

        expect(labyrinthClearRate.combatCache.size).toBe(0);
        expect(labyrinthClearRate._combatCacheMeta.size).toBe(0);
        // Manual re-run (auto:false) is what re-sims instead of reusing the cache
        expect(runSpy).toHaveBeenCalledWith({ auto: false, uncapped: false });
        runSpy.mockRestore();
    });

    test('passes the uncapped flag through to the tile calc', async () => {
        const runSpy = vi.spyOn(labyrinthClearRate, 'runTileCalculation').mockResolvedValue(undefined);

        await labyrinthClearRate.recomputeCombatSims(true);

        expect(runSpy).toHaveBeenCalledWith({ auto: false, uncapped: true });
        runSpy.mockRestore();
    });
});

describe('fullClearTime shows the real expected clear time, uncapped', () => {
    test('seconds, minutes, and hours without a 999+/∞ cap', () => {
        expect(labyrinthClearRate.fullClearTime(48)).toBe('48s');
        expect(labyrinthClearRate.fullClearTime(655)).toBe('10m 55s');
        expect(labyrinthClearRate.fullClearTime(1095)).toBe('18m 15s');
        expect(labyrinthClearRate.fullClearTime(3900)).toBe('1h 5m');
    });

    test('a room that never clears reads as a dash, not a huge number', () => {
        expect(labyrinthClearRate.fullClearTime(Infinity)).toBe('—');
        expect(labyrinthClearRate.fullClearTime(0)).toBe('—');
    });
});

describe('refreshRoomDataFromLive', () => {
    afterEach(() => {
        labyrinthClearRate.roomData = null;
    });

    test('replaces a stale cached grid with the live client grid', () => {
        // The cached websocket snapshot still says the first tile is uncleared…
        labyrinthClearRate.roomData = [[{ isCleared: false }, { isCleared: false }]];
        const spy = vi.spyOn(labyrinthClearRate, 'getLabyrinthFromReactState').mockReturnValue({
            roomData: [[{ isCleared: true }, { isCleared: false }]],
            currentFloor: 2,
        });
        labyrinthClearRate.refreshRoomDataFromLive();
        // …but the live grid knows it is cleared, and wins.
        expect(labyrinthClearRate.roomData[0][0].isCleared).toBe(true);
        expect(labyrinthClearRate.currentFloor).toBe(2);
        spy.mockRestore();
    });

    test('is a no-op when the live grid is unavailable — never blanks the cache', () => {
        const cached = [[{ isCleared: false }]];
        labyrinthClearRate.roomData = cached;
        const spy = vi.spyOn(labyrinthClearRate, 'getLabyrinthFromReactState').mockReturnValue(null);
        labyrinthClearRate.refreshRoomDataFromLive();
        expect(labyrinthClearRate.roomData).toBe(cached);
        spy.mockRestore();
    });

    test('parses a JSON-string roomData from the live grid', () => {
        labyrinthClearRate.roomData = null;
        const spy = vi.spyOn(labyrinthClearRate, 'getLabyrinthFromReactState').mockReturnValue({
            roomData: JSON.stringify([[{ isCleared: true }]]),
        });
        labyrinthClearRate.refreshRoomDataFromLive();
        expect(labyrinthClearRate.roomData[0][0].isCleared).toBe(true);
        spy.mockRestore();
    });

    test('carries a same-floor clear forward when the live read lags a shroud', () => {
        // You shrouded tile [0][1] and hit resim before the update landed, so the
        // live React grid still reads it uncleared.
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate.roomData = [[{ isCleared: true }, { isCleared: true }]];
        const spy = vi.spyOn(labyrinthClearRate, 'getLabyrinthFromReactState').mockReturnValue({
            roomData: [[{ isCleared: true }, { isCleared: false }]],
            currentFloor: 3,
        });
        labyrinthClearRate.refreshRoomDataFromLive();
        // The tracker already knew it was cleared, so it stays cleared — not routed
        // back through.
        expect(labyrinthClearRate.roomData[0][1].isCleared).toBe(true);
        spy.mockRestore();
    });

    test('does not carry clears across a floor change — a fresh floor is fresh', () => {
        // Descended: the old floor's clears must not bleed into the new grid, whose
        // same positions are brand-new rooms.
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate.roomData = [[{ isCleared: true }, { isCleared: true }]];
        const spy = vi.spyOn(labyrinthClearRate, 'getLabyrinthFromReactState').mockReturnValue({
            roomData: [[{ isCleared: false }, { isCleared: false }]],
            currentFloor: 4,
        });
        labyrinthClearRate.refreshRoomDataFromLive();
        expect(labyrinthClearRate.roomData[0][0].isCleared).toBe(false);
        expect(labyrinthClearRate.currentFloor).toBe(4);
        spy.mockRestore();
    });
});

/**
 * The control strip's calculate button.
 *
 * There used to be two of them — a full-width "Calculate Labyrinth" inside the
 * collapsible body and a compact one beside the toggle for a folded bar — and
 * with the body open both sat on screen doing the same thing. Worse, the
 * injection kept only the first copy of the strip it found, so a copy the
 * game's grid re-render had orphaned survived with its own buttons, including
 * one built while auto-calc was off. What is pinned here is the invariant that
 * replaced all of it: one strip, and exactly one calculate button, however many
 * times the injection runs.
 */
describe('one calculate button, however often the strip is injected', () => {
    const strips = () => document.querySelectorAll('.mwi-labyrinth-tile-controls');
    const calcButtons = () => document.querySelectorAll('.mwi-labyrinth-tile-controls-button');
    const visibleCalcButtons = () => Array.from(calcButtons()).filter((b) => b.style.visibility !== 'hidden');

    /** A grid the strip can attach itself above */
    function buildGrid(side = 2) {
        document.body.innerHTML = '';
        const parent = document.createElement('div');
        for (let i = 0; i < side * side; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        const wrapper = document.createElement('div');
        wrapper.appendChild(parent);
        document.body.appendChild(wrapper);
        labyrinthClearRate.roomData = Array.from({ length: side }, () => new Array(side).fill(null));
        labyrinthClearRate.currentFloor = 3;
    }

    /** Auto-calc on or off; every other checkbox setting reads false */
    const setAutoCalc = (on) =>
        configMock.getSetting.mockImplementation((key) => (key === 'labyrinthAutoCalcTiles' ? on : false));

    beforeEach(() => {
        settings.map.clear();
        labyrinthClearRate._tileControlsCollapsed = false;
        labyrinthClearRate.tileCalcRunning = false;
        buildGrid();
    });

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._tileControlsCollapsed = undefined;
        configMock.getSetting.mockImplementation(() => true);
    });

    test('auto-calc off: one strip and one visible calculate button after repeated renders', () => {
        setAutoCalc(false);

        labyrinthClearRate.injectTileControls();
        labyrinthClearRate.injectTileControls();
        labyrinthClearRate.injectTileControls();

        expect(strips()).toHaveLength(1);
        expect(calcButtons()).toHaveLength(1);
        expect(visibleCalcButtons()).toHaveLength(1);
        expect(visibleCalcButtons()[0].textContent).toBe('Calc');
    });

    test('auto-calc on: no manual calculate button at all', () => {
        setAutoCalc(true);

        labyrinthClearRate.injectTileControls();
        labyrinthClearRate.injectTileControls();

        expect(strips()).toHaveLength(1);
        expect(visibleCalcButtons()).toHaveLength(0);
    });

    test('turning auto-calc on hides the button that was already drawn', () => {
        setAutoCalc(false);
        labyrinthClearRate.injectTileControls();
        expect(visibleCalcButtons()).toHaveLength(1);

        setAutoCalc(true);
        labyrinthClearRate.injectTileControls();

        expect(visibleCalcButtons()).toHaveLength(0);
    });

    test('a strip orphaned by a grid re-render is removed rather than left beside the new one', () => {
        setAutoCalc(false);
        labyrinthClearRate.injectTileControls();
        // What a React re-render does: the old bar is detached from the grid it
        // was placed against and parked somewhere else on the page
        const orphan = document.querySelector('.mwi-labyrinth-tile-controls');
        document.body.appendChild(orphan);

        labyrinthClearRate.injectTileControls();

        expect(strips()).toHaveLength(1);
        expect(calcButtons()).toHaveLength(1);
    });

    test('the Uncapped toggle sits beside the precision input and moves the one caps setting', () => {
        setAutoCalc(false);
        labyrinthClearRate.injectTileControls();

        const uncapped = document.querySelector('.mwi-labyrinth-tile-controls-uncapped');
        expect(uncapped).not.toBeNull();
        expect(uncapped.getAttribute('aria-pressed')).toBe('false');
        expect(uncapped.previousElementSibling.className).toContain('precision');

        uncapped.click();

        // One stopping rule for every labyrinth sim, so this button is a view
        // onto the shared select rather than a checkbox setting of its own —
        // the Automation tab and the Lab Sim panel follow the same press
        expect(settings.map.get('labyrinthSimCaps')).toBe('precision');
        expect(uncapped.getAttribute('aria-pressed')).toBe('true');

        // And back, so the toggle is genuinely two-way and nothing leaks
        uncapped.click();
        expect(settings.map.get('labyrinthSimCaps')).toBe('capped');
        expect(uncapped.getAttribute('aria-pressed')).toBe('false');
    });

    test('the plan-for field sits beside the beacon count, reads its setting and never drops below the count', () => {
        setAutoCalc(false);
        settings.map.set('labyrinthBeaconPlanFor', 5);
        labyrinthClearRate.injectTileControls();

        const planFor = document.querySelector('.mwi-labyrinth-tile-controls-beacon-plan-for');
        const count = document.querySelector('.mwi-labyrinth-tile-controls-beacon-count');
        expect(planFor.value).toBe('5');
        expect(planFor.parentElement).toBe(count.parentElement);

        count.value = '3';
        planFor.value = '2';
        planFor.dispatchEvent(new Event('change'));
        expect(planFor.value).toBe('3');
        expect(settings.map.get('labyrinthBeaconPlanFor')).toBe(3);

        planFor.value = '0';
        planFor.dispatchEvent(new Event('change'));
        expect(settings.map.get('labyrinthBeaconPlanFor')).toBe(0);

        // With a beacon plan on the map, a change redraws it for the new total
        const run = vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
        labyrinthClearRate._beaconPlanCells = { fills: [], centers: [] };
        planFor.value = '5';
        planFor.dispatchEvent(new Event('change'));
        expect(run).toHaveBeenCalledTimes(1);
        run.mockRestore();
        labyrinthClearRate._beaconPlanCells = null;
    });
});

/**
 * Cancelling a calculation. The promise is that the work stops — the fight in
 * flight AND the rooms queued behind it — while everything already computed
 * survives, and that the UI does not stay stuck saying "Cancel".
 */
describe('cancelling a floor calculation', () => {
    beforeEach(() => {
        cancelSpy.fn.mockClear();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._simCancelRequested = false;
        labyrinthClearRate.combatCache.clear();
    });

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._simCancelRequested = false;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.simQueue = [];
    });

    test('a cancel terminates the worker, empties the queue, and keeps every cached result', () => {
        labyrinthClearRate.combatCache.set('imp:200:1:1pp:', { clearChance: 0.5 });
        labyrinthClearRate.simQueue = [{ monsterHrid: '/monsters/imp', roomLevel: 200, badge: null }];
        labyrinthClearRate.tileCalcRunning = true;

        labyrinthClearRate.cancelTileCalculation();

        expect(cancelSpy.fn).toHaveBeenCalled();
        expect(labyrinthClearRate.simCancelled()).toBe(true);
        expect(labyrinthClearRate.simQueue).toHaveLength(0);
        // The point of cancelling rather than reloading: prior work survives
        expect(labyrinthClearRate.combatCache.get('imp:200:1:1pp:')).toEqual({ clearChance: 0.5 });
    });

    test('nothing is cancelled when nothing is running', () => {
        labyrinthClearRate.cancelTileCalculation();
        expect(cancelSpy.fn).not.toHaveBeenCalled();
    });

    test('a new batch reopens the cancellation scope', () => {
        labyrinthClearRate.tileCalcRunning = true;
        labyrinthClearRate.cancelTileCalculation();
        expect(labyrinthClearRate.simCancelled()).toBe(true);

        labyrinthClearRate.beginSimBatch();

        expect(labyrinthClearRate.simCancelled()).toBe(false);
    });

    test('the button says Cancel while running and goes back to Calc afterwards', () => {
        const btn = document.createElement('button');
        btn.className = 'mwi-labyrinth-tile-controls-button';
        document.body.appendChild(btn);
        configMock.getSetting.mockImplementation(() => false);
        labyrinthClearRate._tileControlsCollapsed = false;

        labyrinthClearRate.tileCalcRunning = true;
        labyrinthClearRate.syncTileCalcButton(2, 7);
        expect(btn.textContent).toBe('Cancel 2/7');
        expect(btn.style.display).not.toBe('none');

        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate.syncTileCalcButton();
        expect(btn.textContent).toBe('Calc');
        expect(btn.disabled).toBe(false);

        configMock.getSetting.mockImplementation(() => true);
        labyrinthClearRate._tileControlsCollapsed = undefined;
    });

    test('a cancelled room stops the rooms queued behind it', async () => {
        // Two combat rooms; the first sim comes back cancelled, so the second
        // must never be started
        document.body.innerHTML = '';
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [
                { monsterHrid: '/monsters/imp', recommendedLevel: 100, isCleared: false },
                { monsterHrid: '/monsters/imp', recommendedLevel: 120, isCleared: false },
            ],
        ];
        labyrinthClearRate.combatCache.set('kept', { clearChance: 0.9 });
        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            labyrinthClearRate._simCancelRequested = true;
            return { cancelled: true, failed: true, clearChance: 0, expectedSeconds: Infinity };
        });

        await labyrinthClearRate.runTileCalculation();

        expect(spy).toHaveBeenCalledTimes(1);
        expect(labyrinthClearRate.tileCalcRunning).toBe(false);
        expect(labyrinthClearRate._autoCalcFingerprint).toBeNull();
        expect(labyrinthClearRate.combatCache.get('kept')).toEqual({ clearChance: 0.9 });
        spy.mockRestore();
        labyrinthClearRate.roomData = null;
    });
});

/**
 * A treasure/chest room is directly openable — no fight stands between the
 * player and the loot. The game's room objects can still carry a leftover
 * `monsterHrid` on a treasure room (as `combat-battle-counter.js` and
 * `labyrinth-tracker.js` already have to guard against by checking
 * `roomType` rather than trusting `monsterHrid`'s mere presence), so a tile
 * badge painter that keys off `monsterHrid` alone mistakes the chest for a
 * monster and simulates — and draws — a combat clear-chance badge on it.
 */
describe('a chest (treasure room) never gets a combat clear-chance badge', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
    });

    test('a treasure room carrying a leftover monsterHrid is not simulated or badged', async () => {
        const parent = document.createElement('div');
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        parent.appendChild(cell);
        document.body.appendChild(parent);

        labyrinthClearRate.roomData = [
            [
                {
                    roomType: '/labyrinth_room_types/treasure',
                    monsterHrid: '/monsters/imp',
                    recommendedLevel: 100,
                    isCleared: false,
                },
            ],
        ];
        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear');

        await labyrinthClearRate.runTileCalculation();

        expect(spy).not.toHaveBeenCalled();
        expect(cell.querySelector('.mwi-labyrinth-tile-badge')).toBeNull();
        spy.mockRestore();
    });
});

describe('a no-loadout room is keyed on the worn ability kit and its triggers', () => {
    const ability = (hrid, level, triggers = null) => ({ hrid, level, triggers });
    const trig = (value) => [
        {
            dependencyHrid: '/combat_trigger_dependencies/self',
            conditionHrid: '/combat_trigger_conditions/current_hp',
            comparatorHrid: '/combat_trigger_comparators/less_than_equal',
            value,
        },
    ];
    const setBuild = ({ abilities, food = [], equipment }) => {
        dataManagerMock.characterData = { characterInfo: {} };
        dataManagerMock.getInitClientData.mockReturnValue({});
        dataManagerMock.characterEquipment = new Map(
            equipment || [['/item_locations/main_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }]]
        );
        adapterMock.buildPlayerDTO.mockReturnValue({ abilities, food, drinks: [] });
    };
    const key = (monster = '/monsters/imp') => labyrinthClearRate.buildCombatCacheKey(monster, 200);
    const base = () => [null, ability('/abilities/poke', 3, trig(50)), null, null, null];

    afterEach(() => {
        dataManagerMock.characterData = null;
        dataManagerMock.getInitClientData.mockReturnValue(null);
        delete dataManagerMock.characterEquipment;
        adapterMock.buildPlayerDTO.mockReset();
    });

    test('changing an equipped ability or its level moves the key', () => {
        setBuild({ abilities: base() });
        const before = key();
        setBuild({ abilities: [null, ability('/abilities/scratch', 3, trig(50)), null, null, null] });
        expect(key()).not.toBe(before);
        setBuild({ abilities: [null, ability('/abilities/poke', 4, trig(50)), null, null, null] });
        expect(key()).not.toBe(before);
    });

    test('changing a trigger moves the key', () => {
        setBuild({ abilities: base() });
        const before = key();
        setBuild({ abilities: [null, ability('/abilities/poke', 3, trig(30)), null, null, null] });
        expect(key()).not.toBe(before);
    });

    test('slot order matters', () => {
        const a = ability('/abilities/poke', 3);
        const b = ability('/abilities/scratch', 3);
        setBuild({ abilities: [null, a, b, null, null] });
        const before = key();
        setBuild({ abilities: [null, b, a, null, null] });
        expect(key()).not.toBe(before);
    });

    test('food and drink changes leave the key alone', () => {
        setBuild({ abilities: base(), food: [] });
        const before = key();
        setBuild({ abilities: base(), food: [{ hrid: '/items/donut', triggers: null }] });
        expect(key()).toBe(before);
    });

    test('a worn equipment change still moves the key', () => {
        setBuild({ abilities: base() });
        const before = key();
        setBuild({
            abilities: base(),
            equipment: [['/item_locations/main_hand', { itemHrid: '/items/holy_sword', enhancementLevel: 5 }]],
        });
        expect(key()).not.toBe(before);
    });

    test('a room with a saved loadout ignores the worn kit', () => {
        gear.snapshots[3] = { name: 'Cyclops kit', equipment: [] };
        dataManagerMock.characterData = { characterSetting: { labyrinthLoadoutCyclops: 3 }, characterInfo: {} };
        try {
            dataManagerMock.getInitClientData.mockReturnValue({});
            adapterMock.buildPlayerDTO.mockReturnValue({ abilities: base() });
            const before = key('/monsters/cyclops');
            adapterMock.buildPlayerDTO.mockReturnValue({
                abilities: [null, ability('/abilities/scratch', 9), null, null, null],
            });
            expect(key('/monsters/cyclops')).toBe(before);
        } finally {
            delete gear.snapshots[3];
        }
    });
});

/**
 * A precision is part of a result's identity — two rooms simulated to ±1pp and
 * ±0.2pp are different measurements — and so is whether the run was allowed to
 * finish. Both have to survive the trip through the cache, or the Automation
 * tab's own knobs would be read back off results computed under the map's.
 */
describe('precision and the fight cap reach the cache', () => {
    afterEach(() => {
        settings.map.clear();
        labyrinthClearRate.combatCache.clear();
    });

    test('a precision files a result in its own slot, and no precision means the configured one', () => {
        settings.map.set('labyrinthSimPrecision', 1);

        expect(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200, null, 2)).toContain(':2pp:');
        expect(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200)).toContain(':1pp:');
        // Unchanged for every caller that never passes one — the stored keys
        // from before this argument existed still resolve
        expect(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200, null, null)).toBe(
            labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200)
        );
    });

    test('an uncapped run refuses a cached result that stopped on the cap', async () => {
        const key = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        const wide = { clearChance: 0.36, hitTarget: false, trials: 20000 };
        labyrinthClearRate.combatCache.set(key, wide);

        // Capped: the cached answer is the answer
        expect(await labyrinthClearRate.computeCombatClear('/monsters/imp', 200)).toBe(wide);

        // Uncapped: serving that same "(capped)" band back would make the
        // toggle do nothing, so it re-runs instead (and, with no player DTO in
        // this suite, reports that it could not)
        const rerun = await labyrinthClearRate.computeCombatClear('/monsters/imp', 200, { uncapped: true });
        expect(rerun).not.toBe(wide);
        expect(rerun.failed).toBe(true);
        // The cached result is still there for the capped caller
        expect(labyrinthClearRate.combatCache.get(key)).toBe(wide);
    });

    test('an uncapped run does reuse a result that reached its precision target', async () => {
        const key = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        const tight = { clearChance: 0.36, hitTarget: true, trials: 3000 };
        labyrinthClearRate.combatCache.set(key, tight);

        expect(await labyrinthClearRate.computeCombatClear('/monsters/imp', 200, { uncapped: true })).toBe(tight);
    });
});

/**
 * A cached combat result carries the experience a clear pays, worked out from
 * the labyrinth experience upgrade and the Experience community buff. Neither
 * is in the cache key or the build fingerprint, so a purchase or a buff change
 * left the cached EXP / Room and EXP / Hour as they were. The sim's own figures
 * (win rate, time) do not move with either, so the two are recomputed on read
 * instead of re-simming the room.
 */
describe('a cached combat result reads its experience live', () => {
    const KEY_ARGS = ['/monsters/imp', 200];
    const cached = () => ({
        clearChance: 0.5,
        winRate: 0.5,
        expectedSeconds: 20,
        type: 'combat',
        trials: 500,
        roomLevel: 200,
        xpPerRoom: 200 * 50,
        xpPerHour: roomXpPerHour(200 * 50, 20, 0.5),
    });

    beforeEach(() => {
        labyrinthClearRate.combatCache.clear();
        community.levels = {};
        dataManagerMock.characterData = { characterInfo: {} };
        labyrinthClearRate.combatCache.set(labyrinthClearRate.buildCombatCacheKey(...KEY_ARGS), cached());
    });

    afterEach(() => {
        labyrinthClearRate.combatCache.clear();
        community.levels = {};
        dataManagerMock.characterData = null;
    });

    test('buying the experience upgrade changes EXP / Room on the cached result, not its win rate', () => {
        const before = labyrinthClearRate.getCachedCombatResult(...KEY_ARGS);
        dataManagerMock.characterData = { characterInfo: { labyrinthExperienceLevel: 10 } };
        const after = labyrinthClearRate.getCachedCombatResult(...KEY_ARGS);

        expect(after.xpPerRoom).toBeCloseTo(before.xpPerRoom * 1.1, 6);
        expect(after.xpPerHour).toBeGreaterThan(before.xpPerHour);
        expect(after.winRate).toBe(before.winRate);
        expect(after.expectedSeconds).toBe(before.expectedSeconds);
    });

    test('peekCombatClear (the path every badge reads) gets the fresh figure too', () => {
        const before = labyrinthClearRate.peekCombatClear(...KEY_ARGS);
        dataManagerMock.characterData = { characterInfo: { labyrinthExperienceLevel: 20 } };
        expect(labyrinthClearRate.peekCombatClear(...KEY_ARGS).xpPerRoom).toBeCloseTo(before.xpPerRoom * 1.2, 6);
    });

    test('an Experience community buff starting is picked up', () => {
        const before = labyrinthClearRate.getCachedCombatResult(...KEY_ARGS);
        community.levels['/community_buff_types/experience'] = 1;
        expect(labyrinthClearRate.getCachedCombatResult(...KEY_ARGS).xpPerRoom).toBeGreaterThan(before.xpPerRoom);
    });

    test('nothing changed: the stored object itself comes back', () => {
        const stored = labyrinthClearRate.combatCache.get(labyrinthClearRate.buildCombatCacheKey(...KEY_ARGS));
        expect(labyrinthClearRate.getCachedCombatResult(...KEY_ARGS)).toBe(stored);
    });
});

/**
 * The labyrinth token combat upgrades (damage/attack speed/cast speed/crit)
 * are read live off characterInfo and folded into the sim as extra buffs, but
 * buying a level changes no gear, no loadout and no crate — nothing else marks
 * a cached result as belonging to the levels it was simmed under. Without the
 * levels in the key, a result cached before a purchase kept answering for the
 * monster/room/loadout forever, since nothing else about the lookup changed.
 */
describe('a labyrinth token upgrade changes the cache slot', () => {
    afterEach(() => {
        dataManagerMock.characterData = null;
    });

    test('raising a token level moves the key, so an old result is not served back', () => {
        dataManagerMock.characterData = { characterInfo: { labyrinthCombatDamageLevel: 0 } };
        const before = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);

        dataManagerMock.characterData = { characterInfo: { labyrinthCombatDamageLevel: 5 } };
        const after = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);

        expect(after).not.toBe(before);
    });

    test('two levels with no combat upgrades bought share the same key', () => {
        dataManagerMock.characterData = { characterInfo: {} };
        const first = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        dataManagerMock.characterData = { characterInfo: { labyrinthCombatDamageLevel: 0 } };
        const second = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);

        expect(first).toBe(second);
    });
});

/**
 * Guild shrine and achievement combat buffs ride the player DTO into every sim,
 * and nothing else in the key marks them: upgrading a shrine or unlocking an
 * achievement left cached results (and settled 0% badge signatures) answering
 * for the old buffs.
 */
describe('guild and achievement combat buffs change the cache slot', () => {
    const buff = (typeHrid, ratioBoost) => ({ uniqueHrid: `/buff_uniques/${typeHrid}`, typeHrid, ratioBoost });

    afterEach(() => {
        dataManagerMock.characterData = null;
        delete dataManagerMock.getAchievementBuffs;
    });

    test('a guild shrine buff moves the key and the tile signature input', () => {
        dataManagerMock.characterData = { guildActionTypeBuffsMap: { '/action_types/combat': [] } };
        const before = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        dataManagerMock.characterData = {
            guildActionTypeBuffsMap: { '/action_types/combat': [buff('/buff_types/damage', 0.05)] },
        };
        const after = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        expect(after).not.toBe(before);
    });

    test('an unlocked achievement buff moves the key', () => {
        dataManagerMock.characterData = {};
        dataManagerMock.getAchievementBuffs = vi.fn(() => []);
        const before = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        dataManagerMock.getAchievementBuffs = vi.fn(() => [buff('/buff_types/accuracy', 0.02)]);
        expect(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200)).not.toBe(before);
    });

    test('buff order does not move the key, and no buffs leaves it as it was', () => {
        const a = buff('/buff_types/damage', 0.05);
        const b = buff('/buff_types/accuracy', 0.02);
        dataManagerMock.characterData = { guildActionTypeBuffsMap: { '/action_types/combat': [a, b] } };
        const first = labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200);
        dataManagerMock.characterData = { guildActionTypeBuffsMap: { '/action_types/combat': [b, a] } };
        expect(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200)).toBe(first);
        dataManagerMock.characterData = {};
        expect(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200)).not.toContain(':cb=');
    });
});

const adapterMock = await import('../combat-sim/combat-sim-adapter.js');

/**
 * A combat badge reading "0%" is a claim that the room cannot be cleared, and
 * the one way it used to be produced was a sim that never really ran: the
 * loadout snapshots load from IndexedDB after the page does, and a configured
 * loadout that is not in the store yet used to fall through to the gear the
 * character happens to be wearing. Silently simming the wrong build is worse
 * than not simming — it produces a legitimate-looking wrong number that nothing
 * downstream can tell from a real one.
 */
describe('a labyrinth DTO waits for the loadout it is told to wear', () => {
    beforeEach(() => {
        gear.ready = true;
        gear.waiters = [];
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        adapterMock.buildPlayerDTO.mockReturnValue({ hrid: 'player1', equipment: {} });
        adapterMock.applyLoadoutSnapshotToDTO.mockClear();
    });

    afterEach(() => {
        adapterMock.buildPlayerDTO.mockReset();
        gear.ready = true;
    });

    test('a configured loadout with the store still loading is not simmable', () => {
        gear.ready = false;
        expect(labyrinthClearRate.buildLabyrinthPlayerDTO(3)).toBeNull();
        expect(adapterMock.applyLoadoutSnapshotToDTO).not.toHaveBeenCalled();
    });

    test('no loadout configured still sims the worn gear, loaded or not', () => {
        gear.ready = false;
        expect(labyrinthClearRate.buildLabyrinthPlayerDTO(0)).not.toBeNull();
        expect(adapterMock.applyLoadoutSnapshotToDTO).not.toHaveBeenCalled();
    });

    test('a loaded store missing that loadout keeps the worn-gear fallback', () => {
        // A deleted or never-saved loadout: the store has spoken, and the
        // long-standing behaviour answers with the worn gear rather than
        // bricking the room forever
        Object.assign(gear.snapshots, { 1: { name: 'Fighting', equipment: [] } });
        expect(labyrinthClearRate.buildLabyrinthPlayerDTO(3)).not.toBeNull();
        expect(adapterMock.applyLoadoutSnapshotToDTO).not.toHaveBeenCalled();
    });

    test('the DTO carries no combat scrolls, however many are active', () => {
        adapterMock.buildPlayerDTO.mockReturnValue({ hrid: 'player1', scrollBuffs: ['/buff_types/damage'] });
        expect(labyrinthClearRate.buildLabyrinthPlayerDTO(0).scrollBuffs).toEqual([]);
    });

    test('a loaded store holding it applies that loadout', () => {
        Object.assign(gear.snapshots, { 3: { name: 'Fighting', equipment: [] } });
        expect(labyrinthClearRate.buildLabyrinthPlayerDTO(3)).not.toBeNull();
        const [dto, applied] = adapterMock.applyLoadoutSnapshotToDTO.mock.calls[0];
        expect(dto).toMatchObject({ hrid: 'player1' });
        expect(applied).toBe(gear.snapshots[3]);
    });

    test('two loadouts sharing a name each sim as themselves, not the first one found by name', () => {
        // The adapter resolves a *name* with a first-match search, so handing it
        // the name filed every room configured for the second "Lab" under the
        // first one's gear. The id the room is configured with is the identity.
        Object.assign(gear.snapshots, {
            2: { name: 'Lab', equipment: [{ itemHrid: '/items/holy_milking_tool' }] },
            3: { name: 'Lab', equipment: [{ itemHrid: '/items/griffin_bulwark' }] },
        });
        labyrinthClearRate.buildLabyrinthPlayerDTO(3);
        const [, applied] = adapterMock.applyLoadoutSnapshotToDTO.mock.calls[0];
        expect(applied).toBe(gear.snapshots[3]);
    });

    test('a loadout saved without a name is still applied rather than falling back to worn gear', () => {
        Object.assign(gear.snapshots, { 3: { name: '', equipment: [] } });
        labyrinthClearRate.buildLabyrinthPlayerDTO(3);
        expect(adapterMock.applyLoadoutSnapshotToDTO).toHaveBeenCalledTimes(1);
        expect(adapterMock.applyLoadoutSnapshotToDTO.mock.calls[0][1]).toBe(gear.snapshots[3]);
    });

    test('a sim asked for before the loadout arrives reports failure, not a 0% clear', async () => {
        gear.ready = false;
        labyrinthClearRate.combatCache.clear();
        const spy = vi.spyOn(labyrinthClearRate, 'getLabyrinthLoadoutId').mockReturnValue(3);
        try {
            const result = await labyrinthClearRate.computeCombatClear('/monsters/imp', 200);
            expect(result.failed).toBe(true);
            // Nothing was filed under that room, so a retry can still correct it
            expect(labyrinthClearRate.combatCache.size).toBe(0);
        } finally {
            spy.mockRestore();
        }
    });
});

/**
 * The snapshots arriving is precisely the event that makes an unanswerable
 * badge answerable. Its handler invalidated the stale sims and then left the
 * screen alone, so corrected numbers waited for whatever unrelated DOM mutation
 * happened along next — the "self-heals after a bit" half of the symptom.
 */
describe('the snapshot store arriving redraws the table', () => {
    afterEach(() => {
        // domObserver is mocked, so the registrations it handed back are not
        // callable — disable() would only log about them
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.disable();
        labyrinthClearRate.isInitialized = false;
        gear.listeners = [];
        vi.useRealTimers();
    });

    test('a snapshot update injects overlays, the way a setting change does', () => {
        vi.useFakeTimers();
        gear.listeners = [];
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();

        const handler = gear.listeners[gear.listeners.length - 1];
        expect(typeof handler).toBe('function');

        const spy = vi.spyOn(labyrinthClearRate, 'injectOverlays').mockImplementation(() => {});
        handler();
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    test('a teardown inside the settle window cancels the catch-up pass', () => {
        // The ready signal arms two 500 ms catch-up timers. Unregistering the
        // ready handler stops it firing again but cannot cancel a timer already
        // armed, so a character switch inside that window used to let them run
        // on a torn-down feature — re-injecting controls nothing is left to
        // remove, and seeding the cache under whichever character is current by
        // the time the timer fires.
        vi.useFakeTimers();
        gear.listeners = [];
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();

        const seed = vi.spyOn(labyrinthClearRate, '_seedCombatCache').mockImplementation(() => {});
        const controls = vi.spyOn(labyrinthClearRate, 'injectTileControls').mockImplementation(() => {});
        try {
            labyrinthClearRate.unregisterHandlers = [];
            labyrinthClearRate.disable();
            vi.advanceTimersByTime(2000);

            expect(seed).not.toHaveBeenCalled();
            expect(controls).not.toHaveBeenCalled();
        } finally {
            seed.mockRestore();
            controls.mockRestore();
        }
    });
});

/**
 * The persisted cache is keyed on a gear fingerprint hashed from the snapshot
 * store. Seeding that fingerprint while the store is still loading hashes `{}`,
 * so every stored entry — hashed under the real gear — is discarded as a
 * mismatch. That fired on every reload, which is what guaranteed a cold start
 * and the race the 0% badges came out of.
 */
describe('the cold-start cache load waits for the loadout snapshots', () => {
    const sword = { name: 'Fighting', equipment: [{ itemHrid: '/items/sword', enhancementLevel: 5 }] };

    beforeEach(() => {
        db.map.clear();
        gear.waiters = [];
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate._combatCacheLoaded = false;
        labyrinthClearRate._snapshotFingerprint = null;
    });

    afterEach(() => {
        gear.ready = true;
        gear.waiters = [];
    });

    test('a persisted entry survives a reload whose snapshots load late', async () => {
        // What the previous session wrote: an entry stamped with the
        // fingerprint of the gear that is about to finish loading
        Object.assign(gear.snapshots, { 1: sword });
        const loadedFingerprint = labyrinthClearRate._snapshotContentFingerprint();
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];

        const key = 'imp:200:1:1pp:';
        db.map.set('labyrinth:labyrinthCombatSimCache_me', {
            version: COMBAT_CACHE_STORAGE_VERSION,
            entries: [
                {
                    key,
                    result: { clearChance: 0.75, winRate: 0.75 },
                    computedAt: Date.now(),
                    snapshotFingerprint: loadedFingerprint,
                    scriptVersion: null,
                },
            ],
        });

        // The reload: snapshots still loading when the seeding fires
        gear.ready = false;
        const seeded = labyrinthClearRate._seedCombatCache();
        await Promise.resolve();
        expect(labyrinthClearRate._combatCacheLoaded).toBe(false);
        expect(labyrinthClearRate._snapshotFingerprint).toBeNull();

        // The store lands, and the wait releases
        Object.assign(gear.snapshots, { 1: sword });
        gear.ready = true;
        for (const resolve of gear.waiters.splice(0)) resolve(true);
        await seeded;

        expect(labyrinthClearRate._snapshotFingerprint).toBe(loadedFingerprint);
        expect(labyrinthClearRate.combatCache.get(key)).toMatchObject({
            clearChance: 0.75,
            fromPersistedCache: true,
        });
    });
});

/**
 * A stored result is a claim about a fight made by one particular simulator.
 * The key encodes the room, the gear and the stopping rule, and nothing about
 * the engine — so results from before an engine fix were served as current for
 * the whole seven-day TTL.
 */
describe('cached sims do not outlive the simulator that made them', () => {
    beforeEach(() => {
        db.map.clear();
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate._combatCacheLoaded = false;
    });

    test('the storage version has moved past the pre-fix records', () => {
        expect(COMBAT_CACHE_STORAGE_VERSION).toBeGreaterThan(1);
    });

    test('a version 1 document is discarded whole', async () => {
        db.map.set('labyrinth:labyrinthCombatSimCache_me', {
            version: 1,
            entries: [
                {
                    key: 'imp:200:1:1pp:',
                    result: { clearChance: 0.75 },
                    computedAt: Date.now(),
                    snapshotFingerprint: labyrinthClearRate._snapshotContentFingerprint(),
                },
            ],
        });

        await labyrinthClearRate._loadCombatCache();

        expect(labyrinthClearRate.combatCache.size).toBe(0);
    });

    test('an entry from another script version is dropped, the current one kept', async () => {
        const fingerprint = labyrinthClearRate._snapshotContentFingerprint();
        db.map.set('labyrinth:labyrinthCombatSimCache_me', {
            version: COMBAT_CACHE_STORAGE_VERSION,
            entries: [
                {
                    key: 'old:200:0:1pp:',
                    result: { clearChance: 0.75 },
                    computedAt: Date.now(),
                    snapshotFingerprint: fingerprint,
                    // Some earlier build's engine; scriptVersion() is null here
                    scriptVersion: '9.9.9',
                },
                {
                    key: 'now:200:0:1pp:',
                    result: { clearChance: 0.5 },
                    computedAt: Date.now(),
                    snapshotFingerprint: fingerprint,
                    scriptVersion: null,
                },
            ],
        });

        await labyrinthClearRate._loadCombatCache();

        expect(labyrinthClearRate.combatCache.has('old:200:0:1pp:')).toBe(false);
        expect(labyrinthClearRate.combatCache.has('now:200:0:1pp:')).toBe(true);
    });
});

/**
 * A game patch changes the monsters, the gear and the combat rules without a new script version or a gear change, so
 * the results simmed on the old data have to stop answering when the new data arrives.
 */
describe('cached sims do not outlive the game data they ran on', () => {
    const ROOM = ['/monsters/pyre_hunter', 255];
    const onData = (versionTimestamp) => dataManagerMock.getInitClientData.mockReturnValue({ versionTimestamp });

    beforeEach(() => {
        db.map.clear();
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
        labyrinthClearRate._combatCacheLoaded = false;
    });

    afterEach(() => {
        dataManagerMock.getInitClientData.mockReturnValue(null);
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate._combatCacheMeta.clear();
    });

    test('a stored result answers on the same data and not after a patch, even one that lands after the load', async () => {
        onData('2026-11-28T19:47:26Z');
        db.map.set('labyrinth:labyrinthCombatSimCache_me', {
            version: COMBAT_CACHE_STORAGE_VERSION,
            entries: [
                {
                    key: labyrinthClearRate.buildCombatCacheKey(...ROOM),
                    result: { clearChance: 0.07 },
                    computedAt: Date.now(),
                    snapshotFingerprint: labyrinthClearRate._snapshotContentFingerprint(),
                    scriptVersion: null,
                },
            ],
        });
        await labyrinthClearRate._loadCombatCache();
        expect(labyrinthClearRate.getCachedCombatResult(...ROOM)).toMatchObject({ clearChance: 0.07 });

        onData('2026-12-23T08:00:00Z');
        expect(labyrinthClearRate.getCachedCombatResult(...ROOM)).toBeNull();
        expect(labyrinthClearRate.peekCombatClear(...ROOM)).toBeNull();
    });
});

/**
 * The Automation table sims and files its results under one precision and looks
 * them up under the same one. It briefly had a knob of its own, and whenever
 * that differed from the floor map's every lookup missed and every redraw
 * re-simmed every combat row from scratch. There is one number now.
 */
describe('the Automation table looks up what it stores', () => {
    beforeEach(() => {
        settings.map.clear();
        labyrinthClearRate.combatCache.clear();
        document.body.innerHTML = '';
    });

    afterEach(() => {
        settings.map.clear();
        labyrinthClearRate.combatCache.clear();
        document.body.innerHTML = '';
    });

    test('a result is found under the precision it was stored at, by either door', () => {
        settings.map.set('labyrinthSimPrecision', 3);

        const result = { clearChance: 0.62, expectedSeconds: 40 };
        labyrinthClearRate.combatCache.set(
            labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200, null, 3),
            result
        );

        // The table's precision and the map's are the same number now, so the
        // implicit lookup and the explicit one reach the same slot
        expect(labyrinthClearRate.getAutomationSimPrecisionPct()).toBe(3);
        expect(labyrinthClearRate.getCachedCombatResult('/monsters/imp', 200)).toBe(result);
        expect(
            labyrinthClearRate.getCachedCombatResult(
                '/monsters/imp',
                200,
                labyrinthClearRate.getAutomationSimPrecisionPct()
            )
        ).toBe(result);
    });

    test('the table draws the cached badge instead of queueing another sim', () => {
        settings.map.set('labyrinthSimPrecision', 3);

        document.body.innerHTML =
            '<table><tbody><tr>' +
            '<td class="LabyrinthPanel_roomLabel__x"><svg><use href="/sprite#imp"></use></svg></td>' +
            '<td class="LabyrinthPanel_skipThreshold__x"></td>' +
            '</tr></tbody></table>';

        const levelSpy = vi.spyOn(labyrinthClearRate, 'getCombatSkipRoomLevel').mockReturnValue(200);
        const loadoutSpy = vi.spyOn(labyrinthClearRate, 'getLabyrinthLoadoutId').mockReturnValue(0);
        const queueSpy = vi.spyOn(labyrinthClearRate, 'queueCombatSim');
        try {
            labyrinthClearRate.combatCache.set(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', 200, null, 3), {
                clearChance: 0.62,
                expectedSeconds: 40,
            });

            labyrinthClearRate.injectOverlays();

            const badge = document.querySelector('[class*="LabyrinthPanel_skipThreshold"] span');
            expect(badge.textContent).toContain('62%');
            expect(queueSpy).not.toHaveBeenCalled();
        } finally {
            levelSpy.mockRestore();
            loadoutSpy.mockRestore();
            queueSpy.mockRestore();
        }
    });
});

describe('combat recommend search under cancellation', () => {
    afterEach(() => {
        labyrinthClearRate.recommendations.clear();
        vi.restoreAllMocks();
    });

    test('a probe cancelled from outside the batch discards the partial search', async () => {
        vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
        let probes = 0;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            probes++;
            // The first probe passes — bestThreshold is now set — and then a
            // Stop pressed somewhere else (Lab Sim, Combat Sim) kills the
            // worker without setting this batch's cancel flag
            if (probes === 1) return { clearChance: 1, expectedSeconds: 10 };
            return { clearChance: 0, expectedSeconds: Infinity, failed: true, cancelled: true };
        });

        labyrinthClearRate.beginSimBatch();
        const threshold = await labyrinthClearRate.findRecommendedThresholdCombat('/monsters/imp', 0.7);
        // A half-finished search is a lower bound, not a recommendation
        expect(threshold).toBeNull();
    });

    test('an uncancelled search still lands on the highest passing threshold', async () => {
        vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (hrid, roomLevel) => ({
            clearChance: roomLevel <= 100 + 5 - 1 ? 1 : 0,
            expectedSeconds: 10,
        }));

        labyrinthClearRate.beginSimBatch();
        const threshold = await labyrinthClearRate.findRecommendedThresholdCombat('/monsters/imp', 0.7);
        expect(threshold).toBe(5);
    });

    test("the batch's own cancel flag also discards the room mid-search", async () => {
        vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
        let probes = 0;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            probes++;
            if (probes === 2) labyrinthClearRate._simCancelRequested = true;
            return { clearChance: 1, expectedSeconds: 10 };
        });

        labyrinthClearRate.beginSimBatch();
        const threshold = await labyrinthClearRate.findRecommendedThresholdCombat('/monsters/imp', 0.7);
        expect(threshold).toBeNull();
        labyrinthClearRate._simCancelRequested = false;
    });
});

describe('a Stop outlives a later batch reopening the cancellation scope', () => {
    afterEach(() => {
        labyrinthClearRate._recommendBatch = null;
        labyrinthClearRate._simCancelRequested = false;
        vi.restoreAllMocks();
    });

    test('a stopped batch stays cancelled once a newer batch begins', () => {
        const stopped = labyrinthClearRate.beginSimBatch();
        labyrinthClearRate.cancelRunningSims();
        const newer = labyrinthClearRate.beginSimBatch();
        expect(labyrinthClearRate.simCancelled(newer)).toBe(false);
        expect(labyrinthClearRate.simCancelled(stopped)).toBe(true);
        // A batch begun after the Stop is not born cancelled
        expect(newer).toBeGreaterThan(stopped);
    });

    test('a search stopped while another batch starts does not keep probing', async () => {
        vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
        let probes = 0;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            probes++;
            if (probes === 2) {
                // Stop pressed on the search, then a tile pass begins before it unwinds
                labyrinthClearRate.cancelRunningSims();
                labyrinthClearRate.beginSimBatch();
            }
            return { clearChance: 1, expectedSeconds: 10 };
        });

        labyrinthClearRate._recommendBatch = labyrinthClearRate.beginSimBatch();
        const threshold = await labyrinthClearRate.findRecommendedThresholdCombat('/monsters/imp', 0.7);
        expect(threshold).toBeNull();
        expect(probes).toBe(2);
    });
});

describe('recommend badge at the search ceiling', () => {
    const cellHtml =
        '<table><tbody><tr>' +
        '<td class="LabyrinthPanel_roomLabel__x"><svg><use href="/sprite#imp"></use></svg></td>' +
        '<td class="LabyrinthPanel_skipThreshold__x"></td>' +
        '</tr></tbody></table>';

    afterEach(() => {
        labyrinthClearRate.recommendations.clear();
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    test('a threshold equal to the window edge is shown as at-least, not as an answer', () => {
        document.body.innerHTML = cellHtml;
        vi.spyOn(labyrinthClearRate, 'getCombatSkipThreshold').mockReturnValue(60);
        labyrinthClearRate._recommendTargetPct = 70;
        labyrinthClearRate.recommendations.set('/monsters/imp', { threshold: 1000 });

        labyrinthClearRate.injectRecommendationBadges();

        const badge = document.querySelector('.mwi-labyrinth-recommend');
        expect(badge.textContent).toBe('Rec: ≥+1000');
        expect(badge.title).toContain('at least +1000');
        expect(badge.title).toContain('top of its ±1000 window');
    });

    test('an interior threshold keeps the plain form', () => {
        document.body.innerHTML = cellHtml;
        vi.spyOn(labyrinthClearRate, 'getCombatSkipThreshold').mockReturnValue(60);
        labyrinthClearRate._recommendTargetPct = 70;
        labyrinthClearRate.recommendations.set('/monsters/imp', { threshold: 40 });

        labyrinthClearRate.injectRecommendationBadges();

        const badge = document.querySelector('.mwi-labyrinth-recommend');
        expect(badge.textContent).toBe('Rec: +40');
        expect(badge.title).not.toContain('at least');
        expect(badge.title).not.toContain('window');
    });
});

describe('formulas across the widened ±1000 threshold range', () => {
    const zeroMetrics = () => ({
        skillLevelBonus: 0,
        efficiencyBonus: 0,
        actionSpeedBonus: 0,
        successBonus: 0,
        doubleProgressBonus: 0,
        gatheringBonus: 0,
        experienceBonus: 0,
    });

    afterEach(() => {
        vi.restoreAllMocks();
        dataManagerMock.getSkills.mockImplementation(() => []);
    });

    test('skilling at eff+999 clamps success to the 5% floor and reports an impossible room as 0', () => {
        // Level 100 against room 1099 — the top of the new window
        const result = labyrinthClearRate.computeSkillingClearWithParams(zeroMetrics(), 100, 1099);
        expect(result.successChance).toBeCloseTo(0.05, 12);
        expect(result.clearChance).toBe(0);
        expect(result.expectedSeconds).toBe(Infinity);
        expect(Number.isNaN(result.xpPerRoom)).toBe(false);
    });

    test('a heavily buffed character at eff+999 still gets a bounded, finite clear chance', () => {
        const metrics = {
            ...zeroMetrics(),
            efficiencyBonus: 2,
            actionSpeedBonus: 1,
            doubleProgressBonus: 1,
            successBonus: 1,
        };
        const result = labyrinthClearRate.computeSkillingClearWithParams(metrics, 200, 1199);
        // The floor holds even with +100% success gear: the level penalty dwarfs it
        expect(result.successChance).toBeCloseTo(0.05, 12);
        expect(result.clearChance).toBeGreaterThanOrEqual(0);
        expect(result.clearChance).toBeLessThan(1e-6);
        expect(Number.isFinite(result.clearChance)).toBe(true);
        expect(Number.isNaN(result.expectedSeconds)).toBe(false);
    });

    test('enhancing at eff+999 clamps to the floor and never reports NaN', () => {
        const result = labyrinthClearRate.computeEnhancingClearWithParams(zeroMetrics(), 100, 1099);
        expect(result.successChance).toBeCloseTo(0.05, 12);
        expect(result.clearChance).toBeGreaterThanOrEqual(0);
        expect(result.clearChance).toBeLessThan(0.001);
        expect(Number.isNaN(result.clearChance)).toBe(false);
        expect(Number.isNaN(result.expectedSeconds)).toBe(false);
    });

    test('the 100% ceiling holds when the character towers over the room', () => {
        const result = labyrinthClearRate.computeSkillingClearWithParams(zeroMetrics(), 1000, 1);
        expect(result.successChance).toBe(1);
        expect(result.clearChance).toBeLessThanOrEqual(1);
    });

    test('the skilling recommend search stays inside the window and off the clamp', () => {
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level: 100 }]);
        const threshold = labyrinthClearRate.findRecommendedThreshold('/skills/milking', 0.7);
        expect(Number.isFinite(threshold)).toBe(true);
        expect(threshold).toBeGreaterThanOrEqual(-1000);
        // A level-100 character cannot clear rooms 999 above them at 70% — the
        // answer must be a real threshold, not the window edge
        expect(threshold).toBeLessThan(1000);
        // The search invariant: one step higher no longer meets the bar
        const eff = labyrinthClearRate.getEffectiveLevel('/skills/milking');
        const above = labyrinthClearRate.computeSkillingClear('/skills/milking', Math.floor(eff + threshold + 1 - 1));
        expect(above.clearChance).toBeLessThan(0.7);
    });

    test('the enhancing recommendation tooltip quotes the enhancing model, not ordinary skilling', () => {
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/enhancing', level: 100 }]);
        const effective = labyrinthClearRate.getEffectiveLevel('/skills/enhancing');
        const threshold = 21;
        const room = Math.floor(effective + threshold - 1);
        const expected = labyrinthClearRate.computeEnhancingClear(room);
        const tip = labyrinthClearRate._recommendationTooltip('/skills/enhancing', { threshold }, 0, 'note', 'time');
        expect(tip).toContain(`Clear ${(expected.clearChance * 100).toFixed(1)}% at that room`);
        expect(tip).toContain(`${expected.attempts} attempts to reach +${expected.targetLevel}`);
        // The ordinary skilling figure for the same room is a different number
        const ordinary = labyrinthClearRate.computeSkillingClear('/skills/enhancing', room);
        if (ordinary && Math.abs(ordinary.clearChance - expected.clearChance) > 0.001) {
            expect(tip).not.toContain(`Clear ${(ordinary.clearChance * 100).toFixed(1)}% at that room`);
        }
    });

    test('the enhancing tooltip prints the gear term and the clamp the success chance was built with', () => {
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/enhancing', level: 100 }]);
        const base = labyrinthClearRate.computeEnhancingClear(100);
        const crafted = (over) => ({ ...base, ...over });
        // 0.7 x (1 + 0.1 + 0.35) = 1.015, held to 100%
        vi.spyOn(labyrinthClearRate, 'computeEnhancingClear').mockReturnValue(
            crafted({ levelBonus: 0.1, successBonus: 0.35, successChance: 1 })
        );
        const tip = labyrinthClearRate._recommendationTooltip(
            '/skills/enhancing',
            { threshold: 21 },
            0,
            'note',
            'time'
        );
        expect(tip).toContain('Success = 0.7 × (1 + 10.0% + 35.0% gear) = 100.0% (limited to 5%–100%)');
    });

    test.each([
        ['above the character', 21],
        ['far below, held to 100%', -80],
    ])('the skilling tooltip prints the terms its success chance was built with: %s', (_, threshold) => {
        onTestFinished(() => metrics.mockRestore());
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level: 100 }]);
        const metrics = vi.spyOn(labyrinthClearRate, 'getSkillingMetrics').mockImplementation(() => ({
            ...zeroMetrics(),
            skillLevelBonus: 3,
            successBonus: 0.05,
        }));
        const room = Math.floor(labyrinthClearRate.getEffectiveLevel('/skills/milking') + threshold - 1);
        const gap = 103 - room;
        const level = gap * (gap >= 0 ? 0.005 : 0.01);
        const raw = 0.7 * (1 + level + 0.05);

        const tip = labyrinthClearRate._recommendationTooltip('/skills/milking', { threshold }, 0, 'note', 'time');

        expect(tip).toContain('Effective level 103 = base 100 + 3 buffs');
        expect(tip).toContain(
            `Success = 0.7 × (1 ${level >= 0 ? '+' : '−'} ${Math.abs(level * 100).toFixed(1)}% + 5.0% gear) = ` +
                `${(Math.min(1, raw) * 100).toFixed(1)}%${raw > 1 ? ' (limited to 5%–100%)' : ''}\n`
        );
    });

    test('computeEnhancingClear reports the terms its success chance is made of', () => {
        const r = labyrinthClearRate.computeEnhancingClear(50);
        expect(Number.isFinite(r.levelBonus)).toBe(true);
        expect(r.successChance).toBeCloseTo(
            Math.min(1, Math.max(0.05, 0.7 * (1 + r.levelBonus + (Number(r.successBonus) || 0)))),
            10
        );
    });

    test('the enhancing recommend search terminates finitely over the widened window', () => {
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/enhancing', level: 150 }]);
        const threshold = labyrinthClearRate.findRecommendedThreshold('/skills/enhancing', 0.7);
        expect(threshold === null || Number.isFinite(threshold)).toBe(true);
        if (threshold !== null) {
            expect(threshold).toBeGreaterThanOrEqual(-1000);
            expect(threshold).toBeLessThan(1000);
        }
    });

    test('a level-1 character searches the mostly-negative window without hanging', () => {
        const threshold = labyrinthClearRate.findRecommendedThreshold('/skills/milking', 0.7);
        expect(threshold === null || (Number.isFinite(threshold) && Math.abs(threshold) <= 1000)).toBe(true);
    });

    test('getCombatSkipRoomLevel does the plain arithmetic at the new range', () => {
        vi.spyOn(labyrinthClearRate, 'getCombatSkipThreshold').mockReturnValue(1000);
        vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(150);
        expect(labyrinthClearRate.getCombatSkipRoomLevel('/monsters/imp')).toBe(1149);
    });

    // Native MWI persists skip thresholds across -999..999 and the recommendation
    // search above spans the same signed window, so a saved negative threshold is a
    // real setting. Reading it back as 0 stopped Apply Skip matching the row and
    // dropped the clear-rate badge for every negative or zero threshold.
    describe('signed skip thresholds survive the round trip', () => {
        afterEach(() => {
            dataManagerMock.characterData = null;
        });

        test('a negative skilling threshold reads back with its sign', () => {
            dataManagerMock.characterData = { characterSetting: { labyrinthSkipMilking: -22 } };
            expect(labyrinthClearRate.getSkipThreshold('/skills/milking')).toBe(-22);
        });

        test('a negative combat threshold reads back with its sign', () => {
            dataManagerMock.characterData = { characterSetting: { labyrinthSkipGiantShoeBird: -7 } };
            expect(labyrinthClearRate.getCombatSkipThreshold('/monsters/giant_shoe_bird')).toBe(-7);
        });

        test('a negative threshold still names the room it fights, not zero', () => {
            dataManagerMock.characterData = { characterSetting: { labyrinthSkipMilking: -22 } };
            dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level: 100 }]);
            // floor(100 + -22 - 1)
            expect(labyrinthClearRate.getTargetRoomLevel('/skills/milking')).toBe(77);
        });

        test('a negative combat threshold names its room too', () => {
            vi.spyOn(labyrinthClearRate, 'getCombatSkipThreshold').mockReturnValue(-30);
            vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(150);
            expect(labyrinthClearRate.getCombatSkipRoomLevel('/monsters/imp')).toBe(119);
        });

        /**
         * Zero is what the reader returns for a setting that was never saved, and the
         * automation panel reads a room level of 0 as "no skip configured, draw no
         * badge". Deriving a level from it put a badge (and a queued sim) on every row.
         */
        test('an unset threshold still names no room at all', () => {
            dataManagerMock.characterData = { characterSetting: {} };
            dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level: 100 }]);
            expect(labyrinthClearRate.getSkipThreshold('/skills/milking')).toBe(0);
            expect(labyrinthClearRate.getTargetRoomLevel('/skills/milking')).toBe(0);
        });

        test('an unset combat threshold names no room either', () => {
            vi.spyOn(labyrinthClearRate, 'getCombatSkipThreshold').mockReturnValue(0);
            vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(150);
            expect(labyrinthClearRate.getCombatSkipRoomLevel('/monsters/imp')).toBe(0);
        });

        test('an explicitly saved zero is a real threshold, unlike an absent key', () => {
            dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level: 100 }]);
            dataManagerMock.characterData = { characterSetting: { labyrinthSkipMilking: 0 } };
            expect(labyrinthClearRate.getTargetRoomLevel('/skills/milking')).toBeGreaterThan(0);
            dataManagerMock.characterData = { characterSetting: {} };
            expect(labyrinthClearRate.getTargetRoomLevel('/skills/milking')).toBe(0);

            vi.spyOn(labyrinthClearRate, 'getPlayerEffectiveCombatLevel').mockReturnValue(150);
            dataManagerMock.characterData = { characterSetting: { labyrinthSkipImp: 0 } };
            expect(labyrinthClearRate.getCombatSkipRoomLevel('/monsters/imp')).toBe(149);
            dataManagerMock.characterData = { characterSetting: {} };
            expect(labyrinthClearRate.getCombatSkipRoomLevel('/monsters/imp')).toBe(0);
        });

        test('only the derived room level is clamped, never the threshold', () => {
            dataManagerMock.characterData = { characterSetting: { labyrinthSkipMilking: -400 } };
            dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level: 100 }]);
            expect(labyrinthClearRate.getSkipThreshold('/skills/milking')).toBe(-400);
            expect(labyrinthClearRate.getTargetRoomLevel('/skills/milking')).toBe(0);
        });
    });
});

describe('the stale-gear marker on a cached room tile', () => {
    /** Replace the mocked loadoutSnapshot's gear in place, keeping the reference */
    function setGear(equipmentSnapshots) {
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        Object.assign(gear.snapshots, equipmentSnapshots);
    }

    const sword = { equipment: [{ itemHrid: '/items/sword', enhancementLevel: 5 }] };
    const axe = { equipment: [{ itemHrid: '/items/axe', enhancementLevel: 0 }] };

    /** Draw the note for a result and read back what it said */
    const noteFor = (result) => {
        const el = document.createElement('div');
        labyrinthClearRate._appendCacheAgeNote(el, result);
        return el.textContent;
    };

    beforeEach(() => {
        gear.ready = true;
        setGear({ 1: sword });
    });

    test('a result simmed under the gear worn now shows its age, not a mark', () => {
        const fingerprint = labyrinthClearRate._snapshotContentFingerprint();
        const text = noteFor({
            fromPersistedCache: true,
            computedAt: Date.now() - 2 * 60 * 60 * 1000,
            snapshotFingerprint: fingerprint,
        });
        expect(text).toContain('cached');
        expect(text).not.toContain('build changed');
    });

    test('a result simmed under other gear is marked, and the age gives way to it', () => {
        const stale = labyrinthClearRate._snapshotContentFingerprint();
        setGear({ 1: axe });

        const text = noteFor({
            fromPersistedCache: true,
            computedAt: Date.now() - 2 * 60 * 60 * 1000,
            snapshotFingerprint: stale,
        });
        expect(text).toBe('build changed since this was computed');
    });

    test('a result simmed this session is marked too — an equip does not refresh a sim', () => {
        const stale = labyrinthClearRate._snapshotContentFingerprint();
        setGear({ 1: axe });

        // No fromPersistedCache and no age: the case the Recompute button's own
        // tooltip admits to, which the age note could never have shown
        expect(noteFor({ snapshotFingerprint: stale })).toBe('build changed since this was computed');
    });

    test('nothing is marked before the loadout snapshots have landed', () => {
        // Otherwise a reload marks every tile on the floor at once: the
        // fingerprint over an empty snapshot set matches no stored one
        const stale = labyrinthClearRate._snapshotContentFingerprint();
        setGear({});
        gear.ready = false;

        const text = noteFor({ fromPersistedCache: true, computedAt: Date.now() - 1000, snapshotFingerprint: stale });
        expect(text).not.toContain('build changed');
        expect(text).toContain('cached');
    });

    test('an entry stored before the fingerprint existed shows the age only, as before', () => {
        setGear({ 1: axe });
        const text = noteFor({ fromPersistedCache: true, computedAt: Date.now() - 2 * 60 * 60 * 1000 });
        expect(text).toContain('cached');
        expect(text).not.toContain('build changed');
    });

    test('the marker names what the fingerprint checks and nothing else', () => {
        const stale = labyrinthClearRate._snapshotContentFingerprint();
        setGear({ 1: axe });
        const el = document.createElement('div');
        labyrinthClearRate._appendCacheAgeNote(el, { snapshotFingerprint: stale });

        // As of v3 the fingerprint covers loadouts, worn item + enhancement
        // level, the seven combat levels, the ability kit and the house rooms —
        // so "build" is now the honest word. Buffs and consumables are still
        // outside it, and the marker must not imply they were checked
        expect(el.textContent).toBe('build changed since this was computed');
        expect(el.textContent).not.toMatch(/buff|tea|drink|food/i);
        expect(el.firstChild.title).toContain('buffs and consumables are not');
    });
});

/**
 * The Recompute button is behind the Labyrinth tab, inside the Room Logs panel,
 * on a tab strip that panel injects. Registering it as a palette verb is the
 * whole point; a verb left registered after the feature is switched off would
 * be a list entry that quietly does nothing, which is what registration exists
 * to prevent.
 */
describe('the recompute verb', () => {
    afterEach(() => {
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.disable();
        labyrinthClearRate.isInitialized = false;
        resetCommands();
    });

    /** @returns {Object|undefined} The verb, as the palette would see it */
    const verb = () => registeredCommands().find((entry) => entry.name === 'Recompute lab sims');

    test('initialising offers it, and it is a verb rather than a panel', () => {
        resetCommands();
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();

        expect(verb()).toBeDefined();
        expect(verb().kind).toBe('verb');
    });

    test('the room-cell watcher is debounced, so one grid render is one rescan', async () => {
        // The handler rescans the whole grid whatever cell it is handed, and a
        // render inserts every cell at once — undebounced, a 64-room floor was
        // 64 document-wide rescans per game repaint
        const { default: domObserver } = await import('../../core/dom-observer.js');
        domObserver.onClass.mockClear();
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();
        const call = domObserver.onClass.mock.calls.find(([name]) => name === 'LabyrinthTileCalc');
        expect(call).toBeDefined();
        expect(call[3]).toMatchObject({ debounce: true });
    });

    test('the skip-threshold watcher is debounced, so one panel render is one overlay pass', async () => {
        // The panel inserts one skip-threshold element per skill at once; undebounced, each redrew every
        // overlay (~580 ms per Labyrinth visit, measured live)
        const { default: domObserver } = await import('../../core/dom-observer.js');
        domObserver.onClass.mockClear();
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();
        const call = domObserver.onClass.mock.calls.find(([name]) => name === 'LabyrinthClearRate');
        expect(call).toBeDefined();
        expect(call[3]).toMatchObject({ debounce: true });
    });

    test('switching the feature off takes it out of the palette', () => {
        resetCommands();
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.disable();

        expect(verb()).toBeUndefined();
    });

    test('it reports the room count, pluralised', async () => {
        resetCommands();
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();

        const spy = vi.spyOn(labyrinthClearRate, 'recomputeStaleCombatSims');

        spy.mockResolvedValue(3);
        expect(await verb().run()).toBe('3 stale rooms queued');

        spy.mockResolvedValue(1);
        expect(await verb().run()).toBe('1 stale room queued');
        spy.mockRestore();
    });

    test('with nothing to do it says so rather than vanishing', async () => {
        resetCommands();
        labyrinthClearRate.isInitialized = false;
        labyrinthClearRate.initialize();

        const spy = vi.spyOn(labyrinthClearRate, 'recomputeStaleCombatSims').mockResolvedValue(0);
        expect(await verb().run()).toBe('nothing stale');
        // Still listed: an entry you can only find on the days it would have
        // worked is one you cannot learn
        expect(verb()).toBeDefined();
        spy.mockRestore();
    });
});

/**
 * The build fingerprint is what every stored labyrinth record keys on. v1
 * hashed gear alone, so a combat level-up left it unchanged and the replay
 * pooled fights from either side of one — then reported the resulting gap as
 * the sim over-crediting damage. These pin the widened inputs, the version tag
 * that keeps the two definitions from ever matching, and what still does and
 * does not move the value.
 */
const { FINGERPRINT_PREFIX } = await import('./labyrinth-fingerprint.js');
const { gearChangedSince } = await import('./labyrinth-sim-cache.js');

describe('the build fingerprint', () => {
    /** Replace the mocked loadoutSnapshot's gear in place */
    const setGear = (snapshots) => {
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        Object.assign(gear.snapshots, snapshots);
    };

    const skill = (name, level) => ({ skillHrid: `/skills/${name}`, level });
    const levels = (over = {}) => {
        const base = { stamina: 90, intelligence: 80, attack: 95, defense: 92, melee: 99, ranged: 1, magic: 1 };
        return Object.entries({ ...base, ...over }).map(([name, level]) => skill(name, level));
    };

    const sword = { equipment: [{ itemHrid: '/items/sword', enhancementLevel: 5 }] };
    const axe = { equipment: [{ itemHrid: '/items/axe', enhancementLevel: 0 }] };

    beforeEach(() => {
        setGear({ 1: sword });
        dataManagerMock.getSkills.mockReturnValue(levels());
    });

    afterEach(() => {
        dataManagerMock.getSkills.mockReturnValue([]);
    });

    test('a combat level-up moves the fingerprint with the gear held still', () => {
        const before = labyrinthClearRate._snapshotContentFingerprint();
        dataManagerMock.getSkills.mockReturnValue(levels({ melee: 100 }));
        expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
    });

    test('every combat level the sim reads moves it, not just the offensive ones', () => {
        // Stamina is max HP and intelligence is max MP; both decide fights the
        // sim runs, and neither touches an item
        const before = labyrinthClearRate._snapshotContentFingerprint();
        for (const name of ['stamina', 'intelligence', 'attack', 'defense', 'melee', 'ranged', 'magic']) {
            dataManagerMock.getSkills.mockReturnValue(levels({ [name]: 200 }));
            expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
        }
    });

    test('a skilling level does not move it', () => {
        // buildPlayerDTO carries them, Player.createFromDTO never reads one, so
        // no skilling level can change a combat sim's answer — and hashing them
        // would drop the whole combat cache on every woodcutting level
        const before = labyrinthClearRate._snapshotContentFingerprint();
        dataManagerMock.getSkills.mockReturnValue([...levels(), skill('woodcutting', 150)]);
        expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(before);
    });

    test('a gear change still moves it, levels held still', () => {
        const before = labyrinthClearRate._snapshotContentFingerprint();
        setGear({ 1: axe });
        expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
    });

    test('nothing changing leaves it alone', () => {
        expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(labyrinthClearRate._snapshotContentFingerprint());
    });

    test('the value carries its version, so a v1 record can never match one', () => {
        const current = labyrinthClearRate._snapshotContentFingerprint();
        expect(current.startsWith(FINGERPRINT_PREFIX)).toBe(true);
        // A v1 value is the bare djb2 output — no prefix, and no way to collide
        // with a tagged one whatever the hash happens to be
        expect(current).not.toBe(current.slice(FINGERPRINT_PREFIX.length));
    });

    test('a stored v1 fingerprint reads as a gear change, so its cached sims are re-simmed', () => {
        const stored = labyrinthClearRate._hashString('anything the old definition produced');
        expect(gearChangedSince(stored, labyrinthClearRate._snapshotContentFingerprint(), true)).toBe(true);
    });

    describe('what v3 added: abilities and house rooms', () => {
        /** The DTO shape `_simBuildInputs` reads its two new parts off */
        const dto = (over = {}) => ({
            abilities: [
                { hrid: '/abilities/berserk', level: 20, triggers: null },
                { hrid: '/abilities/cleave', level: 15, triggers: null },
                null,
                null,
                null,
            ],
            houseRooms: { '/house_rooms/gym': 5, '/house_rooms/dairy_barn': 0 },
            drinks: [{ hrid: '/items/super_magic_coffee', triggers: null }, null, null],
            food: [null, null, null],
            ...over,
        });

        beforeEach(() => {
            dataManagerMock.characterData = { characterAbilities: [] };
            dataManagerMock.getInitClientData.mockReturnValue({ itemDetailMap: {} });
            adapterMock.buildPlayerDTO.mockReturnValue(dto());
        });

        afterEach(() => {
            dataManagerMock.characterData = null;
            dataManagerMock.getInitClientData.mockReturnValue(null);
            adapterMock.buildPlayerDTO.mockReset();
        });

        test('swapping an equipped ability moves the fingerprint, gear and levels held still', () => {
            const before = labyrinthClearRate._snapshotContentFingerprint();
            adapterMock.buildPlayerDTO.mockReturnValue(
                dto({
                    abilities: [
                        { hrid: '/abilities/berserk', level: 20, triggers: null },
                        { hrid: '/abilities/precision', level: 15, triggers: null },
                        null,
                        null,
                        null,
                    ],
                })
            );
            expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
        });

        test('an ability levelling up moves it too', () => {
            const before = labyrinthClearRate._snapshotContentFingerprint();
            adapterMock.buildPlayerDTO.mockReturnValue(
                dto({
                    abilities: [
                        { hrid: '/abilities/berserk', level: 21, triggers: null },
                        { hrid: '/abilities/cleave', level: 15, triggers: null },
                        null,
                        null,
                        null,
                    ],
                })
            );
            expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
        });

        test('a house room level moves it, and a room standing at 0 does not', () => {
            const before = labyrinthClearRate._snapshotContentFingerprint();
            adapterMock.buildPlayerDTO.mockReturnValue(
                dto({ houseRooms: { '/house_rooms/gym': 6, '/house_rooms/dairy_barn': 0 } })
            );
            expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);

            // Player.createFromDTO skips level 0, so an unbuilt room is not part
            // of the build and must not be part of the hash
            adapterMock.buildPlayerDTO.mockReturnValue(dto({ houseRooms: { '/house_rooms/gym': 5 } }));
            expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(before);
        });

        describe('the worn ability kit only counts while some combat room falls back to it', () => {
            const MONSTERS = [
                { hrid: '/monsters/imp', name: 'Imp' },
                { hrid: '/monsters/fly', name: 'Fly' },
            ];
            const kit = (hrid) => ({
                abilities: [{ hrid, level: 20, triggers: null }, null, null, null, null],
            });
            const settings = (over = {}) => ({
                characterAbilities: [],
                characterSetting: { labyrinthLoadoutImp: 1, labyrinthLoadoutFly: 2, ...over },
            });

            beforeEach(() => {
                labMonsters.list = MONSTERS;
                setGear({ 1: sword, 2: axe });
                dataManagerMock.characterData = settings();
            });

            afterEach(() => {
                labMonsters.list = [];
            });

            test('with a loadout on every room, a swap that only changes the worn kit leaves it alone', () => {
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));
                const before = labyrinthClearRate._snapshotContentFingerprint();
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/cleave')));
                expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(before);
            });

            test('the worn-kit fingerprint a zone-context sim compares still sees that swap', () => {
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));
                const labBefore = labyrinthClearRate._snapshotContentFingerprint();
                const wornBefore = labyrinthClearRate._snapshotContentFingerprint({ wornKit: true });
                // Reading the worn kit is not the same value as ignoring it
                expect(wornBefore).not.toBe(labBefore);

                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/cleave')));
                expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(labBefore);
                expect(labyrinthClearRate._snapshotContentFingerprint({ wornKit: true })).not.toBe(wornBefore);
            });

            test('...and the lab swapping loadouts does not clear the combat cache or recommendations', () => {
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));
                labyrinthClearRate._invalidateIfInputsChanged();
                labyrinthClearRate.combatCache.set('k', { clearChance: 0.5 });
                labyrinthClearRate.recommendations.set('r', { threshold: 3 });

                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/cleave')));
                expect(labyrinthClearRate._invalidateIfInputsChanged()).toBe(false);
                expect(labyrinthClearRate.combatCache.size).toBe(1);
                expect(labyrinthClearRate.recommendations.size).toBe(1);
                labyrinthClearRate.combatCache.clear();
                labyrinthClearRate.recommendations.clear();
            });

            test('with one room on the worn-gear fallback, the same swap invalidates', () => {
                dataManagerMock.characterData = settings({ labyrinthLoadoutFly: 0 });
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));
                labyrinthClearRate._invalidateIfInputsChanged();
                labyrinthClearRate.combatCache.set('k', { clearChance: 0.5 });

                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/cleave')));
                expect(labyrinthClearRate._invalidateIfInputsChanged()).toBe(true);
                expect(labyrinthClearRate.combatCache.size).toBe(0);
            });

            test('a loadout id the store does not hold is a fallback room too', () => {
                dataManagerMock.characterData = settings({ labyrinthLoadoutFly: 99 });
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));
                const before = labyrinthClearRate._snapshotContentFingerprint();
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/cleave')));
                expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
            });

            test('real changes still move it: combat level, a loadout snapshot edit, house, learned level', () => {
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));
                const before = labyrinthClearRate._snapshotContentFingerprint();

                dataManagerMock.getSkills.mockReturnValue(levels({ melee: 100 }));
                expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
                dataManagerMock.getSkills.mockReturnValue(levels());

                setGear({ 1: axe, 2: axe });
                expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
                setGear({ 1: sword, 2: axe });

                adapterMock.buildPlayerDTO.mockReturnValue(
                    dto({ ...kit('/abilities/berserk'), houseRooms: { '/house_rooms/gym': 9 } })
                );
                expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
                adapterMock.buildPlayerDTO.mockReturnValue(dto(kit('/abilities/berserk')));

                setGear({ 1: { ...sword, abilities: [{ abilityHrid: '/abilities/toughness' }] }, 2: axe });
                const named = labyrinthClearRate._snapshotContentFingerprint();
                dataManagerMock.characterData = {
                    ...settings(),
                    characterAbilities: [{ abilityHrid: '/abilities/toughness', level: 9 }],
                };
                expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(named);
            });
        });

        test('changing a tea or a drink does NOT move it', () => {
            // Deliberate: consumables change several times an hour, so hashing
            // them would restart the cohort before it could ever reach the
            // fights a reading needs, and every reading would read "too few to
            // call" forever
            const before = labyrinthClearRate._snapshotContentFingerprint();
            adapterMock.buildPlayerDTO.mockReturnValue(
                dto({
                    drinks: [{ hrid: '/items/super_magic_tea', triggers: null }, null, null],
                    food: [{ hrid: '/items/orange_gummy', triggers: null }, null, null],
                })
            );
            expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(before);
        });

        test('a loadout-named ability levelling up moves it with the equipped kit untouched', () => {
            // A loadout room sims the snapshot's abilities at the character's
            // current levels, which the snapshot itself does not carry
            setGear({ 1: { ...sword, abilities: [{ abilityHrid: '/abilities/toughness' }] } });
            dataManagerMock.characterData = {
                characterAbilities: [{ abilityHrid: '/abilities/toughness', level: 7 }],
            };
            const before = labyrinthClearRate._snapshotContentFingerprint();

            dataManagerMock.characterData = {
                characterAbilities: [{ abilityHrid: '/abilities/toughness', level: 8 }],
            };
            expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
        });

        test('a build that cannot be read yet is a placeholder, not an empty kit', () => {
            // Callers gate on snapshotsReady, so the placeholder is never
            // mistaken for a character who has unequipped everything
            const read = labyrinthClearRate._snapshotContentFingerprint();
            adapterMock.buildPlayerDTO.mockReturnValue(null);
            expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(read);
        });
    });
});

/**
 * A character switch tears the feature down while a sim batch is mid-flight.
 * Everything the batch would otherwise do on its way out belongs to the
 * character that has already gone: the flags the arriving character's own run
 * has since claimed, the timers `disable()` just cancelled, and the badges it
 * would draw onto a board that is no longer the one it was simulating.
 */
describe('a teardown mid-sim', () => {
    beforeEach(() => {
        cancelSpy.fn.mockClear();
        document.body.innerHTML = '';
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._simCancelRequested = false;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.simQueue = [];
    });

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._simCancelRequested = false;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.simQueue = [];
    });

    /** Two combat rooms on a one-row floor, with the cells the tile pass needs */
    const twoRoomFloor = () => {
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [
                { monsterHrid: '/monsters/imp', recommendedLevel: 100, isCleared: false },
                { monsterHrid: '/monsters/imp', recommendedLevel: 120, isCleared: false },
            ],
        ];
    };

    test('the Calculate button still works after a character switch', () => {
        // The guard is the button's own: left true by teardown, every later
        // press is refused in silence — no error, no feedback, nothing happens
        labyrinthClearRate.tileCalcRunning = true;

        labyrinthClearRate.disable();

        expect(labyrinthClearRate.tileCalcRunning).toBe(false);
    });

    test('teardown drops the cached tile results and the fingerprint that revives them', () => {
        // `_autoCalcFingerprint` is what makes an auto pass skip the sims and
        // redraw badges from `_tileResults` instead. Left standing across a
        // switch, it is one matching fingerprint away from painting the
        // departing character's clear chances onto the arriving character's
        // grid — today only the gear snapshot in the fingerprint prevents it.
        labyrinthClearRate._tileResults = new Map([['0,0', { clearChance: 0.9 }]]);
        labyrinthClearRate._autoCalcFingerprint = 'departing-character';

        labyrinthClearRate.disable();

        expect(labyrinthClearRate._tileResults.size).toBe(0);
        expect(labyrinthClearRate._autoCalcFingerprint).toBeNull();
    });

    test('teardown forgets the run itself, not only its grid', () => {
        // `currentLabyrinthState()` answers with `_labyrinth` before it looks at
        // `dataManager.characterData`, so a live message left standing keeps
        // answering for a character who has gone — supplies, floor and all. And
        // `seedFromCharacterData()` only fills `_pathData` when it is null, so a
        // surviving path blocks the arriving character's own from being seeded.
        labyrinthClearRate._labyrinth = { isActive: true, currentFloor: 7, torchCount: 3 };
        labyrinthClearRate._pathData = '[{"x":2,"y":1}]';
        labyrinthClearRate.currentFloor = 7;

        labyrinthClearRate.disable();

        expect(labyrinthClearRate._labyrinth).toBeNull();
        expect(labyrinthClearRate._pathData).toBeNull();
        expect(labyrinthClearRate.currentFloor).toBe(0);
    });

    test('teardown stops the sim in flight, not just the queue behind it', () => {
        labyrinthClearRate.simQueue = [{ monsterHrid: '/monsters/imp', roomLevel: 200, badge: null }];

        labyrinthClearRate.disable();

        expect(cancelSpy.fn).toHaveBeenCalled();
        expect(labyrinthClearRate.simQueue).toHaveLength(0);
    });

    test('a floor calculation torn down mid-room leaves the next run’s state alone', async () => {
        twoRoomFloor();
        const spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            // The character switch lands inside the first room's sim
            labyrinthClearRate.disable();
            // ...and the arriving character starts a calculation of its own
            labyrinthClearRate.tileCalcRunning = true;
            return { clearChance: 0.5, expectedSeconds: 10 };
        });

        await labyrinthClearRate.runTileCalculation();

        // The stale pass simulated one room and stopped, and its `finally` did
        // not clear the flag the arriving character's run now owns
        expect(spy).toHaveBeenCalledTimes(1);
        expect(labyrinthClearRate.tileCalcRunning).toBe(true);
        spy.mockRestore();
        labyrinthClearRate.tileCalcRunning = false;
    });

    test('a recommend run torn down mid-room draws nothing onto the new board', async () => {
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_skipThreshold_abc';
        cell.setAttribute('data-hrid', '/monsters/imp');
        document.body.appendChild(cell);
        const extract = vi
            .spyOn(labyrinthClearRate, 'extractRoomHrid')
            .mockImplementation((el) => el.getAttribute('data-hrid'));
        const inject = vi.spyOn(labyrinthClearRate, 'injectRecommendationBadges').mockImplementation(() => {});
        const search = vi.spyOn(labyrinthClearRate, 'findRecommendedThresholdCombat').mockImplementation(async () => {
            labyrinthClearRate.disable();
            return 5;
        });

        await labyrinthClearRate.runRecommendations();

        expect(inject).not.toHaveBeenCalled();
        search.mockRestore();
        inject.mockRestore();
        extract.mockRestore();
    });
});

describe('a cross-device sync pull combines the fight outcomes', () => {
    test('the registered merge keeps the fuller bucket per room, not the downloaded copy', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');

        const registration = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        expect(registration, 'settings/labyrinthFightOutcomes_me has no sync merge').toBeTruthy();

        // This device has fought the imp forty times; the phone has never seen
        // it and has its own count against the wolf. A whole-key write would
        // leave the pull with the phone's document and the imp's forty fights
        // would be gone, taking the clear rate built on them with it.
        const local = {
            version: 2,
            totals: { imp: { attempts: 40, clears: 30 } },
            seen: {},
            baseline: null,
        };
        const incoming = {
            version: 2,
            totals: { wolf: { attempts: 5, clears: 1 } },
            seen: {},
            baseline: null,
        };

        const merged = registration.merge(local, incoming);
        expect(merged.totals).toEqual({
            imp: { attempts: 40, clears: 30 },
            wolf: { attempts: 5, clears: 1 },
        });
    });

    test('a room both devices fought keeps the bucket that counted more', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        // Never a field-by-field max: that would stitch clears from one count
        // onto attempts from another and invent a rate neither device measured
        const merged = merge(
            { version: 2, totals: { imp: { attempts: 40, clears: 30 } }, seen: {}, baseline: null },
            { version: 2, totals: { imp: { attempts: 4, clears: 4 } }, seen: {}, baseline: null }
        );

        expect(merged.totals.imp).toEqual({ attempts: 40, clears: 30 });
    });
});

describe('a Reset of the fight outcomes survives a sync pull', () => {
    /** A document as one device holds it */
    const doc = (totals, clearedAt) => {
        const document = { version: 2, totals, seen: {}, baseline: null };
        if (clearedAt) document.clearedAt = clearedAt;
        return document;
    };
    const bucket = (attempts, updatedAt) => ({ attempts, clears: 1, updatedAt });

    test('the emptied record wins the round trip a fuller peer would otherwise win', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        // A resets and pushes; B pulls. "Fuller bucket wins" means B's copy
        // beats an emptied one every time, so without the epoch the disowned
        // fights come back - and come back to A on the next pull
        const full = doc({ imp: bucket(40, 500) });
        const afterReset = doc({}, 1_000);

        const bPulled = merge(full, afterReset);
        expect(bPulled.totals).toEqual({});
        expect(bPulled.clearedAt).toBe(1_000);
        expect(merge(afterReset, bPulled).totals).toEqual({});
    });

    test('a room fought since the Reset keeps those fights against a fuller copy from before it', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        const old = doc({ imp: bucket(60, 500) });
        const since = doc({ imp: bucket(5, 2_000) }, 1_000);

        for (const merged of [merge(old, since), merge(since, old)]) {
            expect(merged.totals).toEqual({ imp: bucket(5, 2_000) });
            expect(merged.clearedAt).toBe(1_000);
        }
    });

    test('fights since the Reset outlive a fuller copy an earlier merge filed them under', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        const older = doc({ imp: bucket(11, 500) });
        const peer = doc({ imp: { ...bucket(1, 3_000), byRules: { now: bucket(1, 3_000) } } });
        const reset = doc({}, 2_000);

        const expected = { imp: { ...bucket(1, 3_000), byRules: { now: bucket(1, 3_000) } } };
        for (const met of [merge(older, peer), merge(peer, older)]) {
            expect(met.totals.imp.attempts).toBe(11);
            expect(merge(met, reset).totals).toEqual(expected);
            expect(merge(reset, met).totals).toEqual(expected);
        }
        expect(merge(merge(older, reset), peer).totals).toEqual(expected);
    });

    test('a later clear under the current rules wins a tie, whichever copy is fuller overall', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        const lost = { attempts: 1, clears: 0, updatedAt: 1_000 };
        const won = { attempts: 1, clears: 1, updatedAt: 2_000 };
        const fuller = doc({ imp: { ...bucket(11, 1_000), byRules: { now: lost } } });
        const peer = doc({ imp: { ...bucket(1, 2_000), byRules: { now: won } } });

        for (const merged of [merge(fuller, peer), merge(peer, fuller)]) {
            expect(merged.totals.imp.attempts).toBe(11);
            expect(merged.totals.imp.byRules.now).toEqual(won);
        }
    });

    test('rooms the peer fought after the Reset survive it', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        // The ordering hazard: comparing the epoch against each bucket's own
        // `updatedAt` is what tells a fight from before the Reset from one after
        const afterReset = doc({}, 1_000);
        const peer = doc({ imp: bucket(3, 2_000), wolf: bucket(9, 500) }, 1_000);

        expect(merge(afterReset, peer).totals).toEqual({ imp: bucket(3, 2_000) });
    });

    test('an unstamped bucket loses to a stamped Reset', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        // Written before `updatedAt` existed, so every fight in it predates any
        // Reset that could be pending
        const legacy = doc({ imp: { attempts: 40, clears: 30 } });
        expect(merge(legacy, doc({}, 1_000)).totals).toEqual({});
    });

    test('a baseline marked before the Reset goes with it', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        const marked = { version: 2, totals: {}, seen: {}, baseline: { at: 500, totals: {} } };
        expect(merge(marked, doc({}, 1_000)).baseline).toBe(null);
    });

    test('a record no Reset has touched folds exactly as it did', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        const merged = merge(doc({ imp: { attempts: 40, clears: 30 } }), doc({ wolf: { attempts: 5, clears: 1 } }));
        expect(merged.totals).toEqual({ imp: { attempts: 40, clears: 30 }, wolf: { attempts: 5, clears: 1 } });
        expect('clearedAt' in merged).toBe(false);
    });

    test('a Reset from elsewhere that would drop more than a hundred buckets is refused', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const totals = {};
        for (let i = 0; i < 101; i += 1) totals[`room-${i}`] = bucket(5, 500);

        const merged = merge(doc(totals), doc({}, 1_000));

        expect(Object.keys(merged.totals)).toHaveLength(101);
        // The epoch is held back with the buckets, so the next fold does not
        // quietly finish what this one refused
        expect('clearedAt' in merged).toBe(false);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    test('the refusal never stands in the way of a Reset this device holds', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        const totals = {};
        for (let i = 0; i < 101; i += 1) totals[`room-${i}`] = bucket(5, 500);

        expect(merge(doc({}, 1_000), doc(totals)).totals).toEqual({});
    });

    test('a hundred at once still applies', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');

        const totals = {};
        for (let i = 0; i < 100; i += 1) totals[`room-${i}`] = bucket(5, 500);

        expect(merge(doc(totals), doc({}, 1_000)).totals).toEqual({});
    });

    test('Reset stamps the document it writes, and a room counted afterwards is stamped too', async () => {
        vi.setSystemTime(new Date(5_000));
        labyrinthClearRate._outcomes = { imp: { attempts: 4, clears: 2 } };
        labyrinthClearRate._outcomesLoaded = true;

        await labyrinthClearRate.resetOutcomes();
        expect(db.map.get('settings:labyrinthFightOutcomes_me').clearedAt).toBe(5_000);

        vi.setSystemTime(new Date(6_000));
        await labyrinthClearRate.recordRoomResult({ subjectHrid: '/monsters/imp', roomLevel: 10, seconds: 30 });
        const written = db.map.get('settings:labyrinthFightOutcomes_me');
        expect(Object.values(written.totals)[0].updatedAt).toBe(6_000);
        expect(written.clearedAt).toBe(5_000);
        vi.useRealTimers();
    });
});

describe('the room preview forecast rows', () => {
    /**
     * The labels the tooltip lays down, in order. `renderPreviewContent` builds
     * flex rows of two spans, so the first span of each is its label.
     */
    const previewLabels = (result) => {
        const el = document.createElement('div');
        labyrinthClearRate.currentFloor = 0; // keeps appendExpectedRows out of the list
        labyrinthClearRate.renderPreviewContent(el, result);
        return [...el.children].filter((row) => row.children.length === 2).map((row) => row.children[0].textContent);
    };

    /** The value beside a label, or undefined when the row is absent */
    const previewValue = (result, label) => {
        const el = document.createElement('div');
        labyrinthClearRate.currentFloor = 0;
        labyrinthClearRate.renderPreviewContent(el, result);
        const row = [...el.children].find((r) => r.children?.[0]?.textContent === label);
        return row?.children[1]?.textContent;
    };

    const combatResult = (over = {}) => ({
        type: 'combat',
        monsterName: 'Imp',
        monsterHrid: '/monsters/imp',
        roomLevel: 100,
        clearChance: 0.25,
        winRate: 0.25,
        halfWidth: 0.02,
        hitTarget: true,
        trials: 1000,
        expectedSeconds: 480,
        xpPerRoom: 5000,
        xpPerHour: 37500,
        ...over,
    });

    const skillingResult = (over = {}) => ({
        type: 'skilling',
        clearChance: 0.5,
        workPower: 12.5,
        progressPerSuccess: 12,
        successChance: 0.9,
        doubleChance: 0.1,
        attempts: 24,
        actionSeconds: 5,
        expectedSeconds: 300,
        xpPerRoom: 400,
        xpPerHour: 4800,
        efficiencyDelta: null,
        speedDelta: null,
        ...over,
    });

    test('both tooltips put the forecast pair right after their headline rows', () => {
        const combat = previewLabels(combatResult());
        const skilling = previewLabels(skillingResult());

        expect(combat.slice(0, 4)).toEqual([
            'Clear Chance',
            'Fights Simulated',
            'Est. clear time',
            'Est. room attempts',
        ]);
        expect(skilling.slice(0, 4)).toEqual(['Clear Chance', 'Work Power', 'Est. clear time', 'Est. room attempts']);
    });

    test('the skilling tooltip leads with the clear chance, on the line combat puts it, beside the clear time', () => {
        const combat = previewLabels(combatResult());
        const skilling = previewLabels(skillingResult());
        // Same label, same first line, and the clear time on the same line of both cards
        expect(skilling[0]).toBe(combat[0]);
        expect(skilling.indexOf('Est. clear time')).toBe(combat.indexOf('Est. clear time'));
        expect(skilling.indexOf('Est. room attempts')).toBe(combat.indexOf('Est. room attempts'));

        // Formatted like the combat figure: one decimal, the badge's percentage before rounding
        expect(previewValue(skillingResult({ clearChance: 0.0483 }), 'Clear Chance')).toBe('4.8%');
        expect(previewValue(skillingResult({ clearChance: 0.1525 }), 'Clear Chance')).toBe('15.3%');
        expect(previewValue(skillingResult({ type: 'enhancing', targetLevel: 8 }), 'Clear Chance')).toBe('50.0%');
        // No figure yet: a dash, not NaN%
        expect(previewValue(skillingResult({ clearChance: undefined }), 'Clear Chance')).toBe('—');
    });

    test('the rows below the pair keep the order they had', () => {
        const combat = previewLabels(combatResult());
        expect(combat.slice(4, 6)).toEqual(['EXP / Room', 'EXP / Hour']);

        const skilling = previewLabels(skillingResult());
        expect(skilling.slice(4, 10)).toEqual([
            'Success Rate',
            'Double Progress',
            'Actions in 2m',
            'Action Duration',
            'EXP / Room',
            'EXP / Hour',
        ]);
    });

    test('an enhancing room keeps its target right under the clear chance', () => {
        const labels = previewLabels(skillingResult({ type: 'enhancing', targetLevel: 8 }));
        expect(labels.slice(0, 6)).toEqual([
            'Clear Chance',
            'Target Enhancement',
            'Est. clear time',
            'Est. room attempts',
            'Success Rate',
            'Double Progress',
        ]);
    });

    test('expected attempts is one over the clear chance, the same on both sides', () => {
        // A quarter chance is four entries to a clear, and the same arithmetic
        // stands behind the skilling tooltip's half chance
        expect(previewValue(combatResult({ clearChance: 0.25 }), 'Est. room attempts')).toBe('4.0');
        expect(previewValue(skillingResult({ clearChance: 0.5 }), 'Est. room attempts')).toBe('2.0');
    });

    test('a room that never clears has no attempts row rather than an infinity', () => {
        expect(previewValue(combatResult({ clearChance: 0, expectedSeconds: Infinity }), 'Est. room attempts')).toBe(
            undefined
        );
        expect(previewValue(skillingResult({ clearChance: 0, expectedSeconds: Infinity }), 'Est. room attempts')).toBe(
            undefined
        );
    });
});

/**
 * The progress bar over a floor calculation. Its denominator is every
 * calculable room and rooms that need no sim (cached, already badged) count as
 * done from the start, so the bar is monotonic, never restarts from zero, and
 * does not lurch when a run of cache hits comes back at once.
 */
describe('floor calculation progress bar', () => {
    const IMP = '/monsters/imp';
    const roomsOf = (levels) => levels.map((lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false }));

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        vi.restoreAllMocks();
    });

    test('cached rooms count as done up front and the bar only ever climbs', async () => {
        const parent = document.createElement('div');
        for (let i = 0; i < 4; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [roomsOf([100, 110, 120, 130])];
        for (const lvl of [100, 110]) {
            const key = labyrinthClearRate.buildCombatCacheKey(IMP, lvl, null, clampPrecisionPct(undefined));
            labyrinthClearRate.combatCache.set(key, { clearChance: 0.9, hitTarget: true });
        }
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (hrid, lvl) => {
            const cached = labyrinthClearRate.peekCombatClear(hrid, lvl);
            return cached || { clearChance: 0.5, expectedSeconds: 10 };
        });
        const seq = [];
        const real = labyrinthClearRate.setTileProgress.bind(labyrinthClearRate);
        vi.spyOn(labyrinthClearRate, 'setTileProgress').mockImplementation((ratio) => {
            seq.push(ratio);
            real(ratio);
        });

        await labyrinthClearRate.runTileCalculation();

        // Two of four rooms were cached: the bar opens at half, not at zero
        expect(seq[0]).toBe(0.5);
        expect(seq).not.toContain(0);
        for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThanOrEqual(seq[i - 1]);
        expect(seq[seq.length - 1]).toBe(1);
        // Cache hits are not steps: 0.5 -> 0.75 (one sim) -> 1 (the other)
        expect(seq.filter((r) => r > 0.5 && r < 1)).toEqual([0.75]);
    });
});

describe('floor calculation across a floor change', () => {
    const IMP = '/monsters/imp';
    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate.currentFloor = 0;
        vi.restoreAllMocks();
    });

    test('a sim still pending when the floor changes cannot write the old floor back', async () => {
        const parent = document.createElement('div');
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        parent.appendChild(cell);
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        let release;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );

        const pass = labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(labyrinthClearRate.tileCalcRunning).toBe(true);

        // The floor advances while the sim is awaited; the old cell is still attached
        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });
        expect(labyrinthClearRate.tileCalcRunning).toBe(false);

        release({ clearChance: 0.9, expectedSeconds: 10 });
        await pass;

        expect(labyrinthClearRate._tileResults.size).toBe(0);
        expect(labyrinthClearRate.calculatedTileKeys.size).toBe(0);
        expect(cell.querySelector('.mwi-labyrinth-tile-badge')).toBeNull();
        // The fenced pass did not re-arm the flag it no longer owns
        expect(labyrinthClearRate.tileCalcRunning).toBe(false);
    });

    test('a floor change leaves the shared sim epoch and queues alone, so Recommend and the badge queue clean up', async () => {
        const parent = document.createElement('div');
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        parent.appendChild(cell);
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        let release;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        const cancelSpy = vi.spyOn(labyrinthClearRate, 'cancelRunningSims');

        const pass = labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));

        // A Recommend / badge-queue batch in flight: it captured the epoch before its await
        const epoch = labyrinthClearRate.simEpoch();
        let recommendRunning = true;
        const recommend = (async () => {
            await Promise.resolve();
            // The same finally contract both batches use: clean up only while the epoch matches
            if (labyrinthClearRate.simEpoch() === epoch) recommendRunning = false;
        })();

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });
        expect(cancelSpy).not.toHaveBeenCalled();
        expect(labyrinthClearRate.simEpoch()).toBe(epoch);
        expect(labyrinthClearRate.simCancelled()).toBe(false);

        await recommend;
        expect(recommendRunning).toBe(false);
        release({ clearChance: 0.9, expectedSeconds: 10 });
        await pass;
        expect(labyrinthClearRate.tileCalcRunning).toBe(false);
    });
});

describe('floor calculation progress bar across a retry', () => {
    const IMP = '/monsters/imp';
    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        if (labyrinthClearRate.autoTileTimer) clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.autoTileTimer = null;
        labyrinthClearRate.autoTileRetryCount = 0;
        vi.restoreAllMocks();
    });

    test('a cached 0% is counted done up front like any cached room, and the bar only climbs', async () => {
        const parent = document.createElement('div');
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        parent.appendChild(cell);
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate.autoTileRetryCount = 0;
        const key = labyrinthClearRate.buildCombatCacheKey(IMP, 100, null, clampPrecisionPct(undefined));
        labyrinthClearRate.combatCache.set(key, { clearChance: 0, hitTarget: true });
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (hrid, lvl) =>
            labyrinthClearRate.peekCombatClear(hrid, lvl)
        );
        const seq = [];
        const real = labyrinthClearRate.setTileProgress.bind(labyrinthClearRate);
        vi.spyOn(labyrinthClearRate, 'setTileProgress').mockImplementation((ratio) => {
            seq.push(ratio);
            real(ratio);
        });

        await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(seq[0]).toBe(1);
        for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThanOrEqual(seq[i - 1]);
    });

    test('cancelling after a failed room does not show the failed room as done', async () => {
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [100, 110].map((lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false })),
        ];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (_hrid, lvl) =>
            lvl === 100
                ? { failed: true, clearChance: 0, expectedSeconds: Infinity }
                : { cancelled: true, failed: true, clearChance: 0, expectedSeconds: Infinity }
        );
        const seq = [];
        const real = labyrinthClearRate.setTileProgress.bind(labyrinthClearRate);
        vi.spyOn(labyrinthClearRate, 'setTileProgress').mockImplementation((ratio) => {
            seq.push(ratio);
            real(ratio);
        });

        await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(seq[seq.length - 1]).toBe(0);
    });

    test('a last room left for a retry never touches full and drops back', async () => {
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [100, 110].map((lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false })),
        ];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate.autoTileRetryCount = 0;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (_hrid, lvl) =>
            lvl === 110 ? { failed: true, clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.5 }
        );
        const seq = [];
        const real = labyrinthClearRate.setTileProgress.bind(labyrinthClearRate);
        vi.spyOn(labyrinthClearRate, 'setTileProgress').mockImplementation((ratio) => {
            seq.push(ratio);
            real(ratio);
        });

        await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(seq).not.toContain(1);
        for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThanOrEqual(seq[i - 1]);
    });
});

/**
 * A genuine 0% room is cached like any result (a sim off incomplete inputs reports
 * `failed` instead, see computeCombatClear), so the floor has to count as settled
 * once it is judged, or every grid re-render and every labyrinth_updated re-sims
 * every 0% room and refills the bar for as long as the floor map is open.
 */
describe('a floor with a 0% room settles once its retries are spent', () => {
    const IMP = '/monsters/imp';
    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._tileResults?.clear();
        if (labyrinthClearRate.autoTileTimer) clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.autoTileTimer = null;
        labyrinthClearRate.autoTileRetryCount = 0;
        labyrinthClearRate._autoCalcFingerprint = null;
        vi.restoreAllMocks();
    });

    const mountFloor = () => {
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [100, 110].map((lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false })),
        ];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate.autoTileRetryCount = 0;
        return parent;
    };

    /** The first pass and each retry the pass schedules, run straight through */
    const runPassAndRetries = async () => {
        await labyrinthClearRate.runTileCalculation({ auto: true });
        while (labyrinthClearRate.autoTileTimer) {
            clearTimeout(labyrinthClearRate.autoTileTimer);
            labyrinthClearRate.autoTileTimer = null;
            await labyrinthClearRate.runTileCalculation({ auto: true });
        }
    };

    test('a genuine 0% room is not re-simmed by later auto triggers', async () => {
        const parent = mountFloor();
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );

        await runPassAndRetries();
        const settledAfter = sims.mock.calls.length;
        expect(labyrinthClearRate._autoCalcFingerprint).not.toBeNull();

        // A game re-render wipes both badges; auto triggers keep arriving
        parent.querySelectorAll('.mwi-labyrinth-tile-badge').forEach((el) => el.remove());
        for (let i = 0; i < 5; i++) await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(sims.mock.calls.length).toBe(settledAfter);
        // ...and both badges, the 0% one included, are restored from the last pass
        expect(parent.querySelectorAll('.mwi-labyrinth-tile-badge').length).toBe(2);
        expect(parent.children[1].textContent).toContain('0%');
    });

    test('a room that could not sim is retried by a later trigger once ready, and the 0% room is not', async () => {
        // Codex P2 on #364: readiness is not in the fingerprint, so settling
        // over a room whose inputs were not ready left it unbadged until a
        // manual Calculate. Lv.110 is a genuine 0%; Lv.120 fails until ready.
        const parent = document.createElement('div');
        for (let i = 0; i < 3; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [100, 110, 120].map((lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false })),
        ];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate.autoTileRetryCount = 0;
        let ready = false;
        const sims = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (_hrid, lvl) => {
            if (lvl === 110) return { clearChance: 0, expectedSeconds: Infinity };
            if (lvl === 120 && !ready) return { failed: true, clearChance: 0, expectedSeconds: Infinity };
            return { clearChance: 0.9, expectedSeconds: 30 };
        });

        await runPassAndRetries();
        // Not settled while a room is still unjudged
        expect(labyrinthClearRate._autoCalcFingerprint).toBeNull();
        expect(parent.children[2].querySelector('.mwi-labyrinth-tile-badge')).toBeNull();

        // The store finishes loading; the next trigger, after a re-render wiped
        // every badge, sims only the room that never ran
        ready = true;
        parent.querySelectorAll('.mwi-labyrinth-tile-badge').forEach((el) => el.remove());
        sims.mockClear();
        await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(sims.mock.calls.map(([, lvl]) => lvl)).toEqual([120]);
        expect(parent.children[2].textContent).toContain('90%');
        expect(parent.children[1].textContent).toContain('0%');
        expect(labyrinthClearRate._autoCalcFingerprint).not.toBeNull();

        // Settled now: further triggers sim nothing
        sims.mockClear();
        for (let i = 0; i < 3; i++) await labyrinthClearRate.runTileCalculation({ auto: true });
        expect(sims).not.toHaveBeenCalled();
    });

    test('a settled 0% room is re-simmed when the build changes, and not while it stays the same', async () => {
        // Codex P2 on #364: the settled key outlived the inputs it was judged
        // under, so a gear change let a new pass run and the pass then skipped
        // the room, leaving the old 0% badge up until a manual Calculate.
        mountFloor();
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        try {
            await runPassAndRetries();

            // Same build: nothing is simmed, however many triggers arrive
            sims.mockClear();
            labyrinthClearRate._autoCalcFingerprint = null; // even with the floor gate open
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims).not.toHaveBeenCalled();

            // New gear: the floor fingerprint moves, and both rooms are judged again
            gear.snapshots[7] = { name: 'Upgraded', equipment: [{ itemHrid: '/items/griffin_bulwark' }] };
            sims.mockClear();
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims.mock.calls.map(([, lvl]) => lvl).sort()).toEqual([100, 110]);
        } finally {
            delete gear.snapshots[7];
        }
    });

    test('a settled 0% room is re-simmed when the sim hours ceiling changes', async () => {
        // A capped run that ended at 0% can clear with more simulated hours to run in
        mountFloor();
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        try {
            await runPassAndRetries();
            sims.mockClear();
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims).not.toHaveBeenCalled();

            settings.map.set('labyrinthSimMaxHours', 77);
            sims.mockClear();
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims.mock.calls.map(([, lvl]) => lvl)).toContain(110);
        } finally {
            settings.map.delete('labyrinthSimMaxHours');
        }
    });

    test('with Uncapped switched on, an auto pass still re-sims on an hours change: it runs capped', async () => {
        // Codex P2 on #364: the signature read the Uncapped toggle, but an auto
        // pass always runs capped, so its runs were recorded as uncapped and a
        // change to the hours ceiling they actually stopped at never re-simmed
        mountFloor();
        settings.map.set('labyrinthSimCaps', 'precision');
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        try {
            await runPassAndRetries();
            expect(sims.mock.calls.every(([, , options]) => options?.uncapped === false)).toBe(true);

            settings.map.set('labyrinthSimMaxHours', 77);
            sims.mockClear();
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims.mock.calls.map(([, lvl]) => lvl)).toContain(110);
        } finally {
            settings.map.delete('labyrinthSimCaps');
            settings.map.delete('labyrinthSimMaxHours');
        }
    });

    test('a manual uncapped pass is not undone by later capped auto passes, and the two do not alternate', async () => {
        mountFloor();
        settings.map.set('labyrinthSimCaps', 'precision');
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        try {
            await labyrinthClearRate.runTileCalculation();
            expect(sims.mock.calls.every(([, , options]) => options?.uncapped === true)).toBe(true);

            sims.mockClear();
            for (let i = 0; i < 3; i++) await labyrinthClearRate.runTileCalculation({ auto: true });
            // An uncapped result answers a capped request, and the hours ceiling
            // never bound it, so changing it does not either
            settings.map.set('labyrinthSimMaxHours', 77);
            for (let i = 0; i < 3; i++) await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims).not.toHaveBeenCalled();
        } finally {
            settings.map.delete('labyrinthSimCaps');
            settings.map.delete('labyrinthSimMaxHours');
        }
    });

    test('a zero-target auto pass over satisfied results records the new fingerprint, and only then', async () => {
        // Codex P2 on #364: after a manual uncapped pass the hours ceiling changes
        // the floor fingerprint but every tile still satisfies it, so the pass
        // found nothing to run and left the fingerprint stale, repeating the full
        // scan on every repaint
        mountFloor();
        settings.map.set('labyrinthSimCaps', 'precision');
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        try {
            await labyrinthClearRate.runTileCalculation();
            settings.map.set('labyrinthSimMaxHours', 77);
            const changed = labyrinthClearRate._tileCalcFingerprint();
            expect(labyrinthClearRate._autoCalcFingerprint).not.toBe(changed);

            sims.mockClear();
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims).not.toHaveBeenCalled();
            expect(labyrinthClearRate._autoCalcFingerprint).toBe(changed);

            // A pass that is zero for any other reason does not record: here a
            // room whose inputs changed under it becomes a target again
            labyrinthClearRate._autoCalcFingerprint = null;
            labyrinthClearRate.calculatedTileKeys.clear();
            sims.mockClear();
            await runPassAndRetries();
            expect(sims).toHaveBeenCalled();
        } finally {
            settings.map.delete('labyrinthSimCaps');
            settings.map.delete('labyrinthSimMaxHours');
        }
    });

    test('a settled combat room is re-simmed when its assigned loadout changes, and not otherwise', async () => {
        // Codex P2 on #364: the loadout a monster is fought in is part of the
        // combat cache key, and was missing from both the tile's settled inputs
        // and the floor fingerprint, so reassigning it left the old badge up
        mountFloor();
        const setting = { labyrinthLoadoutImp: 2 };
        dataManagerMock.characterData = { characterSetting: setting, characterInfo: {} };
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        try {
            await runPassAndRetries();

            sims.mockClear();
            for (let i = 0; i < 3; i++) await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims).not.toHaveBeenCalled();

            setting.labyrinthLoadoutImp = 5;
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims.mock.calls.map(([, lvl]) => lvl).sort()).toEqual([100, 110]);
        } finally {
            dataManagerMock.characterData = null;
        }
    });

    test('a skilling room is worked out again when the skill levels up, and not otherwise', async () => {
        const parent = document.createElement('div');
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_roomCell_abc';
        parent.appendChild(cell);
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [[{ skillHrid: '/skills/milking', recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate._tileResults?.clear();
        dataManagerMock.characterData = { characterSetting: {}, characterInfo: {} };
        let level = 90;
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level }]);
        const worked = vi.spyOn(labyrinthClearRate, 'computeSkillingClear');
        try {
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(worked).toHaveBeenCalledTimes(1);

            worked.mockClear();
            for (let i = 0; i < 3; i++) await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(worked).not.toHaveBeenCalled();

            level = 95;
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(worked).toHaveBeenCalledTimes(1);
        } finally {
            dataManagerMock.characterData = null;
            dataManagerMock.getSkills.mockImplementation(() => []);
        }
    });

    test('a 0% room simmed in worn gear is re-simmed when the worn gear changes; a loadout room is not', async () => {
        // Codex P2 on #364: a room with no assigned loadout sims the worn gear,
        // which neither the cache key nor the build fingerprint described, so a
        // settled 0% outlived a gear change. Imp has no loadout; the Cyclops
        // fights in loadout 3, so the lab swapping worn gear must not touch it.
        const CYCLOPS = '/monsters/cyclops';
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            [
                { monsterHrid: IMP, recommendedLevel: 110, isCleared: false },
                { monsterHrid: CYCLOPS, recommendedLevel: 110, isCleared: false },
            ],
        ];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate.autoTileRetryCount = 0;
        gear.snapshots[3] = { name: 'Cyclops kit', equipment: [{ itemHrid: '/items/griffin_bulwark' }] };
        dataManagerMock.characterData = { characterSetting: { labyrinthLoadoutCyclops: 3 }, characterInfo: {} };
        dataManagerMock.characterEquipment = new Map([
            ['/item_locations/main_hand', { itemHrid: '/items/cheese_sword', enhancementLevel: 0 }],
        ]);
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async () => ({ clearChance: 0, expectedSeconds: Infinity }));
        try {
            await runPassAndRetries();

            sims.mockClear();
            for (let i = 0; i < 3; i++) await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims).not.toHaveBeenCalled();

            // The lab (or the player) puts other gear on
            dataManagerMock.characterEquipment = new Map([
                ['/item_locations/main_hand', { itemHrid: '/items/holy_sword', enhancementLevel: 5 }],
            ]);
            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(sims.mock.calls.map(([hrid]) => hrid)).toEqual([IMP]);
        } finally {
            delete gear.snapshots[3];
            dataManagerMock.characterData = null;
            delete dataManagerMock.characterEquipment;
        }
    });

    test('an auto 0% on a cell repainted mid-sim is judged and settled like any result', async () => {
        // A 0% is a result like any other now (it is cached, see computeCombatClear), so a
        // repainted cell keeps it for the restore to paint and the tile counts as judged
        const parent = mountFloor();
        labyrinthClearRate.autoTileRetryCount = 3;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async (_hrid, lvl) => {
            if (lvl !== 110) return { clearChance: 0.9, expectedSeconds: 30 };
            const stale = parent.children[1];
            const fresh = document.createElement('div');
            fresh.className = stale.className;
            parent.replaceChild(fresh, stale);
            return { clearChance: 0, expectedSeconds: Infinity };
        });

        await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(labyrinthClearRate._tileResults.has('1,0')).toBe(true);
        expect(labyrinthClearRate.calculatedTileKeys.has('1,0')).toBe(true);
        expect(labyrinthClearRate.calculatedTileKeys.has('0,0')).toBe(true);
    });

    test('a manual Calculate still re-sims the settled 0% room', async () => {
        mountFloor();
        const sims = vi
            .spyOn(labyrinthClearRate, 'computeCombatClear')
            .mockImplementation(async (_hrid, lvl) =>
                lvl === 110 ? { clearChance: 0, expectedSeconds: Infinity } : { clearChance: 0.9, expectedSeconds: 30 }
            );
        await runPassAndRetries();
        const settledAfter = sims.mock.calls.length;
        await labyrinthClearRate.runTileCalculation();
        expect(sims.mock.calls.length).toBe(settledAfter + 2);
    });
});

/**
 * Pressing Path while the rooms are still being calculated. It waits for the
 * calculation to settle and then paths once; it neither interrupts the
 * calculation nor judges partial results, and a second press withdraws the wait.
 */
describe('Path pressed during a floor calculation', () => {
    const IMP = '/monsters/imp';
    let pathBtn;
    let refresh;

    beforeEach(() => {
        const parent = document.createElement('div');
        for (let i = 0; i < 2; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        pathBtn = document.createElement('button');
        pathBtn.className = 'mwi-labyrinth-tile-controls-path-button';
        pathBtn.textContent = 'Path';
        document.body.appendChild(pathBtn);
        labyrinthClearRate.roomData = [
            [
                { monsterHrid: IMP, recommendedLevel: 100, isCleared: false },
                { monsterHrid: IMP, recommendedLevel: 110, isCleared: false },
            ],
        ];
        // The first line of a path run; counting it counts runs
        refresh = vi.spyOn(labyrinthClearRate, 'refreshRoomDataFromLive').mockImplementation(() => {});
    });

    afterEach(() => {
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._pathQueued = false;
        labyrinthClearRate._simCancelRequested = false;
        vi.restoreAllMocks();
    });

    test('a press is queued, shown as waiting, and a second press withdraws it', async () => {
        labyrinthClearRate.tileCalcRunning = true;

        await labyrinthClearRate.runPathCalculation();
        expect(pathBtn.textContent).toBe('Path (waiting...)');
        expect(pathBtn.disabled).toBe(false);

        await labyrinthClearRate.runPathCalculation();
        expect(pathBtn.textContent).toBe('Path');
        expect(refresh).not.toHaveBeenCalled();
    });

    test('the queued path runs once when the calculation settles, and never again', async () => {
        let pressed = false;
        let runsAtPress = -1;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            // Pressed once, mid-calculation: nothing has run yet
            if (!pressed) {
                pressed = true;
                await labyrinthClearRate.runPathCalculation();
                runsAtPress = refresh.mock.calls.length;
            }
            return { clearChance: 0.5, expectedSeconds: 10 };
        });

        await labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(labyrinthClearRate.pathCalcRunning).toBe(false));
        expect(runsAtPress).toBe(0);
        const runs = refresh.mock.calls.length;
        expect(runs).toBeGreaterThan(0);
        expect(pathBtn.textContent).toBe('Path');

        // A later calculation has nothing queued behind it
        labyrinthClearRate.combatCache.clear();
        await labyrinthClearRate.runTileCalculation();
        expect(refresh.mock.calls.length).toBe(runs);
    });

    test('an auto pass that schedules a retry keeps the queued path until the retry settles', async () => {
        vi.useFakeTimers();
        try {
            labyrinthClearRate.autoTileRetryCount = 0;
            // A settled fingerprint from an earlier test would gate this auto pass out
            labyrinthClearRate._autoCalcFingerprint = null;
            labyrinthClearRate.calculatedTileKeys = null;
            let first = true;
            vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
                if (first) {
                    first = false;
                    await labyrinthClearRate.runPathCalculation();
                    // Inputs not ready: the auto pass will retry this room
                    return { failed: true, clearChance: 0, expectedSeconds: Infinity };
                }
                return { clearChance: 0.5, expectedSeconds: 10 };
            });

            await labyrinthClearRate.runTileCalculation({ auto: true });
            expect(refresh).not.toHaveBeenCalled();
            expect(labyrinthClearRate._pathQueued).toBe(true);
            expect(pathBtn.textContent).toBe('Path (waiting...)');

            await vi.advanceTimersByTimeAsync(2500);
            await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
            expect(labyrinthClearRate._pathQueued).toBe(false);
        } finally {
            if (labyrinthClearRate.autoTileTimer) clearTimeout(labyrinthClearRate.autoTileTimer);
            labyrinthClearRate.autoTileTimer = null;
            labyrinthClearRate.autoTileRetryCount = 0;
            vi.useRealTimers();
        }
    });

    test('a toolbar rebuilt mid-wait shows the queued path', () => {
        labyrinthClearRate._pathQueued = true;
        labyrinthClearRate.setPathButtonRunning(false);
        expect(pathBtn.textContent).toBe('Path (waiting...)');
    });

    test('cancelling the calculation withdraws the queued path', async () => {
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            await labyrinthClearRate.runPathCalculation();
            labyrinthClearRate._simCancelRequested = true;
            return { cancelled: true, failed: true, clearChance: 0, expectedSeconds: Infinity };
        });

        await labyrinthClearRate.runTileCalculation();

        expect(refresh).not.toHaveBeenCalled();
        expect(labyrinthClearRate._pathQueued).toBe(false);
        expect(pathBtn.textContent).toBe('Path');
    });
});

/**
 * The Accuracy tab scores every room in the record — thousands of them — and a
 * skilling room's inputs are per skill. Each room used to rebuild them, which
 * resolves the skill's loadout against the whole inventory, and that is what
 * made the tab lag when it opened and on every redraw while it stayed open.
 */
describe('the accuracy snapshot scores a skill once, not once per room', () => {
    afterEach(() => {
        labyrinthClearRate._outcomes = {};
        labyrinthClearRate._outcomesLoaded = false;
        dataManagerMock.getInitClientData.mockReturnValue(null);
        vi.restoreAllMocks();
    });

    test('one metrics build per skill, and the same predictions as without the memo', async () => {
        const totals = {};
        for (const skill of ['milking', 'foraging']) {
            for (let level = 60; level < 90; level++) {
                totals[`/skills/${skill}:${level}`] = {
                    subjectHrid: `/skills/${skill}`,
                    kind: 'skilling',
                    roomLevel: level,
                    attempts: 3,
                    clears: 2,
                };
            }
        }
        dataManagerMock.characterData = { characterSetting: {}, characterInfo: {} };
        dataManagerMock.getSkills.mockReturnValue([
            { skillHrid: '/skills/milking', level: 80 },
            { skillHrid: '/skills/foraging', level: 75 },
        ]);
        dataManagerMock.getInitClientData.mockReturnValue(afterPatchData());
        labyrinthClearRate._outcomes = countedUnder(afterPatchData(), totals);
        labyrinthClearRate._outcomesLoaded = true;
        vi.spyOn(labyrinthClearRate, 'loadOutcomes').mockResolvedValue(undefined);
        const build = vi.spyOn(labyrinthClearRate, '_computeSkillingMetrics');
        // One time slice: the memo is rebuilt per slice by design, and a slow runner would otherwise slice here
        vi.spyOn(performance, 'now').mockReturnValue(0);

        const { rows } = await labyrinthClearRate.accuracySnapshot();

        expect(build).toHaveBeenCalledTimes(2);
        // The memo is gone once the pass is over, so a later caller sees live inputs
        expect(labyrinthClearRate._skillingMetricsMemo).toBeNull();
        for (const row of rows) {
            expect(row.now).toBe(labyrinthClearRate.predictedClearChance(row.subjectHrid, row.level, 'skilling'));
        }
        expect(rows.every((row) => Number.isFinite(row.now))).toBe(true);
        dataManagerMock.characterData = null;
        dataManagerMock.getSkills.mockReturnValue([]);
    });
});

describe('floor calculation and rooms revealed mid-pass', () => {
    const IMP = '/monsters/imp';
    const makeCells = (n) => {
        const parent = document.createElement('div');
        const cells = [];
        for (let i = 0; i < n; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
            cells.push(cell);
        }
        document.body.appendChild(parent);
        return cells;
    };
    afterEach(() => {
        vi.useRealTimers();
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate._autoCalcDeferred = false;
        if (labyrinthClearRate.autoTileTimer) clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.autoTileTimer = null;
        labyrinthClearRate.autoTileRetryCount = 0;
        dataManagerMock.getInitClientData.mockReturnValue(null);
        vi.restoreAllMocks();
    });

    test('an auto trigger that lands while a pass runs is replayed once the pass settles', async () => {
        makeCells(2);
        const room = (lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false });
        labyrinthClearRate.roomData = [[room(100), null]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        let release;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        const scheduleSpy = vi.spyOn(labyrinthClearRate, 'scheduleAutoTileCalc').mockImplementation(() => {});

        const pass = labyrinthClearRate.runTileCalculation({ auto: true });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        // A beacon reveals the second room while the first sim is awaited
        labyrinthClearRate.roomData = [[room(100), room(110)]];
        await labyrinthClearRate.runTileCalculation({ auto: true });
        expect(scheduleSpy).not.toHaveBeenCalled();

        release({ clearChance: 0.9, expectedSeconds: 10 });
        await pass;
        expect(scheduleSpy).toHaveBeenCalledTimes(1);
    });

    test('a result for a cell the game repainted mid-pass is restored onto the fresh cell', async () => {
        const [cell] = makeCells(1);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            const fresh = document.createElement('div');
            fresh.className = 'LabyrinthPanel_roomCell_abc';
            cell.replaceWith(fresh);
            return { clearChance: 0.9, expectedSeconds: 10 };
        });

        await labyrinthClearRate.runTileCalculation({ auto: true });

        const live = document.querySelector('.LabyrinthPanel_roomCell_abc');
        expect(live).not.toBe(cell);
        expect(live.querySelector('.mwi-labyrinth-tile-badge')).not.toBeNull();
    });

    test('an auto 0% for a repainted cell is kept for the restore and settled, not retried', async () => {
        const [cell] = makeCells(1);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        labyrinthClearRate.autoTileRetryCount = 0;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            const fresh = document.createElement('div');
            fresh.className = 'LabyrinthPanel_roomCell_abc';
            cell.replaceWith(fresh);
            return { clearChance: 0, expectedSeconds: Infinity };
        });

        await labyrinthClearRate.runTileCalculation({ auto: true });

        expect(labyrinthClearRate._tileResults.size).toBe(1);
        expect(labyrinthClearRate.calculatedTileKeys.has('0,0')).toBe(true);
        expect(labyrinthClearRate.autoTileRetryCount).toBe(0);
    });

    test('a Path queued during a pass waits for the deferred pass instead of pathing at once', async () => {
        makeCells(1);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        let release;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        vi.spyOn(labyrinthClearRate, 'scheduleAutoTileCalc').mockImplementation(() => {});
        const pathSpy = vi.spyOn(labyrinthClearRate, 'runPathCalculation').mockImplementation(() => {});

        const pass = labyrinthClearRate.runTileCalculation({ auto: true });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        labyrinthClearRate._pathQueued = true;
        await labyrinthClearRate.runTileCalculation({ auto: true });
        release({ clearChance: 0.9, expectedSeconds: 10 });
        await pass;

        expect(pathSpy).not.toHaveBeenCalled();
        expect(labyrinthClearRate._pathQueued).toBe(true);
    });

    test('a queued Path runs at once when Auto-calc was switched off before the deferred pass', async () => {
        makeCells(1);
        labyrinthClearRate.roomData = [[{ monsterHrid: IMP, recommendedLevel: 100, isCleared: false }]];
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        let release;
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                })
        );
        vi.spyOn(labyrinthClearRate, 'scheduleAutoTileCalc').mockImplementation(() => {});
        const pathSpy = vi.spyOn(labyrinthClearRate, 'runPathCalculation').mockImplementation(() => {});

        const pass = labyrinthClearRate.runTileCalculation({ auto: true });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        labyrinthClearRate._pathQueued = true;
        await labyrinthClearRate.runTileCalculation({ auto: true });
        configMock.getSetting.mockImplementation((key) => key !== 'labyrinthAutoCalcTiles');
        try {
            release({ clearChance: 0.9, expectedSeconds: 10 });
            await pass;
        } finally {
            configMock.getSetting.mockImplementation(() => true);
        }

        expect(pathSpy).toHaveBeenCalledTimes(1);
        expect(labyrinthClearRate._pathQueued).toBe(false);
    });
});

/**
 * Opening the Accuracy tab on a 3,241-fight record froze the page for one
 * 1,274 ms frame: every room in the record was scored in a single synchronous
 * pass. The rows are now built in time slices with a frame handed back between
 * them, and must come out exactly as the single pass made them.
 */
const { accuracyRows: singlePassRows } = await import('./labyrinth-outcome-log.js');
const { wilsonInterval: wilsonForRows } = await import('../combat-sim/engine/wilson.js');

describe('the accuracy snapshot hands the browser frames on a large record', () => {
    afterEach(() => {
        labyrinthClearRate._outcomes = {};
        labyrinthClearRate._outcomesLoaded = false;
        labyrinthClearRate._skillPredictionCache = null;
        labyrinthClearRate.combatCache.clear();
        delete globalThis.scheduler;
        dataManagerMock.characterData = null;
        dataManagerMock.getSkills.mockReturnValue([]);
        dataManagerMock.getInitClientData.mockReturnValue(null);
        vi.restoreAllMocks();
    });

    const record = () => {
        const totals = {};
        for (const skill of ['milking', 'foraging', 'enhancing']) {
            for (let level = 60; level < 160; level++) {
                totals[`/skills/${skill}:${level}`] = {
                    subjectHrid: `/skills/${skill}`,
                    kind: 'skilling',
                    roomLevel: level,
                    attempts: 3,
                    clears: level % 3,
                    predicted: 0.5,
                };
            }
        }
        for (let level = 60; level < 160; level++) {
            totals[`/monsters/imp:${level}`] = {
                subjectHrid: '/monsters/imp',
                kind: 'combat',
                roomLevel: level,
                attempts: 2,
                clears: 1,
            };
            if (level % 2)
                labyrinthClearRate.combatCache.set(labyrinthClearRate.buildCombatCacheKey('/monsters/imp', level), {
                    clearChance: 0.8,
                });
        }
        return totals;
    };

    test('yields between slices, and the rows are exactly what one pass builds', async () => {
        dataManagerMock.characterData = { characterSetting: {}, characterInfo: {} };
        dataManagerMock.getSkills.mockReturnValue([
            { skillHrid: '/skills/milking', level: 120 },
            { skillHrid: '/skills/foraging', level: 110 },
            { skillHrid: '/skills/enhancing', level: 100 },
        ]);
        const totals = record();
        dataManagerMock.getInitClientData.mockReturnValue(afterPatchData());
        labyrinthClearRate._outcomes = countedUnder(afterPatchData(), totals);
        labyrinthClearRate._outcomesLoaded = true;
        vi.spyOn(labyrinthClearRate, 'loadOutcomes').mockResolvedValue(undefined);
        let yields = 0;
        globalThis.scheduler = {
            yield: () => {
                yields++;
                return Promise.resolve();
            },
        };
        // A clock that moves a millisecond per reading, so the slices are deterministic
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => ++clock);

        const { rows, summary } = await labyrinthClearRate.accuracySnapshot();

        expect(yields).toBeGreaterThan(10);
        const orderOf = (hrid) => labyrinthClearRate.subjectSortIndex(hrid);
        const single = singlePassRows(totals, {
            predictedFor: (hrid, level, kind) => labyrinthClearRate.predictedClearChance(hrid, level, kind),
            interval: wilsonForRows,
            orderOf,
        });
        expect(rows).toEqual(single);
        expect(summary.buckets).toBe(400);
    });

    test('a reopen reuses the skilling predictions while their inputs are unchanged', async () => {
        dataManagerMock.characterData = { characterSetting: {}, characterInfo: {} };
        let level = 120;
        dataManagerMock.getSkills.mockImplementation(() => [{ skillHrid: '/skills/milking', level }]);
        dataManagerMock.getInitClientData.mockReturnValue(afterPatchData());
        labyrinthClearRate._outcomes = countedUnder(afterPatchData(), record());
        labyrinthClearRate._outcomesLoaded = true;
        vi.spyOn(labyrinthClearRate, 'loadOutcomes').mockResolvedValue(undefined);
        const worked = vi.spyOn(labyrinthClearRate, 'computeSkillingClear');

        await labyrinthClearRate.accuracySnapshot();
        expect(worked).toHaveBeenCalled();
        worked.mockClear();
        await labyrinthClearRate.accuracySnapshot();
        expect(worked).not.toHaveBeenCalled();

        // A level-up is a new input, so the rooms of that skill are scored again
        level = 121;
        await labyrinthClearRate.accuracySnapshot();
        expect(worked).toHaveBeenCalled();
    });
});

describe('the live clear chance and the room-tile calculator start on their own settings', () => {
    let webSocketHook;
    let domObserver;
    const toggles = { labyrinthClearRate: true, labyrinthLiveProgress: true };

    const LIVE_EVENTS = ['labyrinth_room_progress', 'battle_updated', 'new_battle'];
    const registered = () => webSocketHook.on.mock.calls.map(([event]) => event);
    const removed = () => webSocketHook.off.mock.calls.map(([event]) => event);

    beforeEach(async () => {
        webSocketHook = (await import('../../core/websocket.js')).default;
        domObserver = (await import('../../core/dom-observer.js')).default;
        labyrinthClearRate.disable();
        webSocketHook.on.mockClear();
        webSocketHook.off.mockClear();
        domObserver.onClass.mockClear();
        configMock.getSetting.mockImplementation((key) =>
            key in toggles ? toggles[key] : key !== 'labyrinthSimHiddenRooms'
        );
    });

    afterEach(() => {
        labyrinthClearRate.disable();
        toggles.labyrinthClearRate = true;
        toggles.labyrinthLiveProgress = true;
        configMock.getSetting.mockImplementation(() => true);
    });

    test('live alone wires all three live handlers and none of the calculator', () => {
        toggles.labyrinthClearRate = false;
        labyrinthClearRate.initialize();

        expect(registered().sort()).toEqual([...LIVE_EVENTS].sort());
        expect(domObserver.onClass).not.toHaveBeenCalled();
        expect(labyrinthClearRate.isInitialized).toBe(false);
        expect(labyrinthClearRate.isRunning()).toBe(true);
    });

    test('a live progress message draws the readout with the calculator off', () => {
        toggles.labyrinthClearRate = false;
        document.body.innerHTML =
            '<div class="Header_actionName__x"><div class="Header_displayName__y">Lab</div></div>';
        labyrinthClearRate.initialize();

        const handler = webSocketHook.on.mock.calls.find(([event]) => event === 'labyrinth_room_progress')[1];
        handler({ successRate: 1, actionTimeMs: 6000, actionCounter: 0, currentWorkValue: 0, targetWorkValue: 10 });
        expect(document.querySelector('.mwi-labyrinth-live-progress')?.textContent).toContain('Clear');

        // Switched off mid-room: the next message takes the readout down
        toggles.labyrinthLiveProgress = false;
        handler({ successRate: 1, actionTimeMs: 6000, actionCounter: 1, currentWorkValue: 1, targetWorkValue: 10 });
        expect(document.querySelector('.mwi-labyrinth-live-progress')).toBeNull();
        document.body.innerHTML = '';
    });

    test('the calculator alone leaves the live handlers unwired', () => {
        toggles.labyrinthLiveProgress = false;
        labyrinthClearRate.initialize();

        expect(registered()).toEqual(expect.arrayContaining(['labyrinth_updated', 'setting_updated']));
        // The record hears of fights beginning by itself
        const own = registered().filter((event) => LIVE_EVENTS.includes(event));
        expect(own).toEqual(['new_battle']);
        expect(labyrinthClearRate.newBattleHandler).toBeFalsy();
        expect(domObserver.onClass).toHaveBeenCalled();
        expect(labyrinthClearRate.isRunning()).toBe(true);
    });

    test('both off wires nothing', () => {
        toggles.labyrinthClearRate = false;
        toggles.labyrinthLiveProgress = false;
        labyrinthClearRate.initialize();

        expect(webSocketHook.on).not.toHaveBeenCalled();
        expect(labyrinthClearRate.isRunning()).toBe(true);
    });

    test('switching the calculator on after live brought the module up starts only the calculator', () => {
        toggles.labyrinthClearRate = false;
        labyrinthClearRate.initialize();
        toggles.labyrinthClearRate = true;
        // What the registry reads before re-entering initialize() on a setting change
        expect(labyrinthClearRate.isRunning()).toBe(false);

        labyrinthClearRate.initialize();
        expect(registered().filter((event) => event === 'labyrinth_room_progress')).toHaveLength(1);
        expect(registered()).toContain('labyrinth_updated');
        expect(labyrinthClearRate.isRunning()).toBe(true);
    });

    test('switching live on after the calculator brought the module up starts the live half once', () => {
        toggles.labyrinthLiveProgress = false;
        labyrinthClearRate.initialize();
        toggles.labyrinthLiveProgress = true;
        expect(labyrinthClearRate.isRunning()).toBe(false);

        labyrinthClearRate.initialize();
        labyrinthClearRate.initialize();
        for (const event of LIVE_EVENTS) {
            expect(registered().filter((e) => e === event)).toHaveLength(event === 'new_battle' ? 2 : 1);
        }
        expect(registered().filter((e) => e === 'labyrinth_updated')).toHaveLength(1);
    });

    test('disable removes the live handlers it wired, and a fresh initialize wires them again', () => {
        toggles.labyrinthClearRate = false;
        labyrinthClearRate.initialize();
        labyrinthClearRate.disable();

        expect(removed()).toEqual(expect.arrayContaining(LIVE_EVENTS));
        expect(labyrinthClearRate.liveProgressHandler).toBeNull();
        expect(labyrinthClearRate.isRunning()).toBe(false);

        webSocketHook.on.mockClear();
        labyrinthClearRate.initialize();
        expect(registered().sort()).toEqual([...LIVE_EVENTS].sort());
    });
});

describe('each half comes down when its own setting is switched off', () => {
    let webSocketHook;
    let domObserver;
    const toggles = { labyrinthClearRate: true, labyrinthLiveProgress: true };
    const LIVE_EVENTS = ['labyrinth_room_progress', 'battle_updated', 'new_battle'];
    const registered = () => webSocketHook.on.mock.calls.map(([event]) => event);
    const removed = () => webSocketHook.off.mock.calls.map(([event]) => event);
    const change = (key, value) => {
        toggles[key] = value;
        for (const w of [...settingWatchers]) if (w.key === key) w.cb(value);
    };

    beforeEach(async () => {
        webSocketHook = (await import('../../core/websocket.js')).default;
        domObserver = (await import('../../core/dom-observer.js')).default;
        // Earlier suites mock onClass to return nothing, leaving undefined unregisters behind
        labyrinthClearRate.unregisterHandlers = [];
        labyrinthClearRate.disable();
        webSocketHook.on.mockClear();
        webSocketHook.off.mockClear();
        domObserver.onClass.mockClear();
        domObserver.onClass.mockImplementation(() => () => {});
        configMock.getSetting.mockImplementation((key) =>
            key in toggles ? toggles[key] : key !== 'labyrinthSimHiddenRooms'
        );
        labyrinthClearRate.initialize();
    });

    afterEach(() => {
        labyrinthClearRate.disable();
        toggles.labyrinthClearRate = true;
        toggles.labyrinthLiveProgress = true;
        configMock.getSetting.mockImplementation(() => true);
    });

    test('closing the calculator removes its handlers and style and leaves the live half wired', () => {
        expect(labyrinthClearRate.isInitialized).toBe(true);
        webSocketHook.off.mockClear();
        webSocketHook.on.mockClear();
        change('labyrinthClearRate', false);

        expect(removed()).toEqual(expect.arrayContaining(['labyrinth_updated', 'setting_updated', 'loadouts_updated']));
        expect(labyrinthClearRate.wsHandler).toBeNull();
        expect(labyrinthClearRate.isInitialized).toBe(false);
        expect(labyrinthClearRate.styleEl).toBeNull();
        // The live half is rewired once and still answers
        expect(labyrinthClearRate.liveProgressHandler).toBeTypeOf('function');
        expect(registered().sort()).toEqual([...LIVE_EVENTS].sort());
        expect(labyrinthClearRate.isRunning()).toBe(true);
    });

    test('closing the live half removes only its handlers and leaves the calculator wired', () => {
        webSocketHook.off.mockClear();
        change('labyrinthLiveProgress', false);

        expect([...removed()].sort()).toEqual([...LIVE_EVENTS].sort());
        expect(labyrinthClearRate.liveProgressHandler).toBeNull();
        expect(labyrinthClearRate.battleHandler).toBeNull();
        expect(labyrinthClearRate.isInitialized).toBe(true);
        expect(labyrinthClearRate.wsHandler).toBeTypeOf('function');
    });

    test('both off leaves nothing wired, and reopening restores each half once', () => {
        change('labyrinthClearRate', false);
        change('labyrinthLiveProgress', false);
        expect(labyrinthClearRate.wsHandler).toBeNull();
        expect(labyrinthClearRate.liveProgressHandler).toBeNull();
        expect(labyrinthClearRate.isInitialized).toBe(false);
        expect(labyrinthClearRate.isRunning()).toBe(true);

        // Opening is the registry's: it sees the module down and re-enters initialize()
        webSocketHook.on.mockClear();
        toggles.labyrinthClearRate = true;
        toggles.labyrinthLiveProgress = true;
        expect(labyrinthClearRate.isRunning()).toBe(false);
        labyrinthClearRate.initialize();
        expect(registered()).toContain('labyrinth_updated');
        for (const event of LIVE_EVENTS) {
            expect(registered().filter((e) => e === event)).toHaveLength(event === 'new_battle' ? 2 : 1);
        }
        expect(settingWatchers.filter((w) => w.key === 'labyrinthClearRate')).toHaveLength(1);
    });

    test('closing the calculator also detaches the room log from its sim source', async () => {
        const { default: labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');
        const spy = vi.spyOn(labyrinthRoomLogs, 'useSimSource');
        change('labyrinthClearRate', false);
        expect(spy).toHaveBeenLastCalledWith(null);
        // Reopening hands it back
        spy.mockClear();
        toggles.labyrinthClearRate = true;
        labyrinthClearRate.initialize();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toEqual(expect.objectContaining({ forecast: expect.any(Function) }));
        spy.mockRestore();
    });

    test('disable() retires the sim source for Room Logs to drop after its flush', async () => {
        const { default: labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');
        const useSpy = vi.spyOn(labyrinthRoomLogs, 'useSimSource');
        const retireSpy = vi.spyOn(labyrinthRoomLogs, 'retireSimSource');
        useSpy.mockClear();
        labyrinthClearRate.disable();
        expect(retireSpy).toHaveBeenCalledTimes(1);
        expect(useSpy).not.toHaveBeenCalledWith(null);
        useSpy.mockRestore();
        retireSpy.mockRestore();
    });

    test("a character switch's final report lands in the departing record and leaves nothing for the arriving one", async () => {
        const { default: labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');
        const dm = await import('../../core/data-manager.js');
        const useSpy = vi.spyOn(labyrinthRoomLogs, 'useSimSource');
        useSpy.mockClear();
        labyrinthClearRate.disable();
        labyrinthClearRate.initialize();
        const source = useSpy.mock.calls[0][0];
        useSpy.mockRestore();
        db.map.clear();
        db.hold = null;
        labyrinthClearRate.forgetOutcomes();
        const aKey = 'settings:labyrinthFightOutcomes_me';
        const bKey = 'settings:labyrinthFightOutcomes_iron456';
        db.map.set(aKey, { version: 2, totals: { 'A:1': { attempts: 1, clears: 1 } } });
        db.map.set(bKey, { version: 2, totals: { 'B:1': { attempts: 5, clears: 2 } } });

        try {
            // The registry's order: the calculator is disabled (dropping its record), Room Logs then
            // reports its last room through the retired source, then drops the source's state, then the id moves
            labyrinthClearRate.disable();
            await source.record({ subjectHrid: '/monsters/imp', roomLevel: 200, kind: 'combat', actions: 0 });
            source.forget();
            dm.default.getCurrentCharacterId.mockReturnValue('iron456');
            await labyrinthClearRate.loadOutcomes();

            expect(Object.keys(db.map.get(aKey).totals).sort()).toEqual(['/monsters/imp@200', 'A:1']);
            expect(Object.keys(labyrinthClearRate._outcomes)).toEqual(['B:1']);

            await labyrinthClearRate.saveOutcomes();
            expect(Object.keys(db.map.get(bKey).totals)).toEqual(['B:1']);
        } finally {
            dm.default.getCurrentCharacterId.mockReturnValue('me');
            labyrinthClearRate.forgetOutcomes();
        }
    });

    test('disable drops the setting watchers', () => {
        labyrinthClearRate.disable();
        expect(settingWatchers).toHaveLength(0);
    });
});

describe('narrow labyrinth toolbar', () => {
    test('leaves the native entries row and wraps complete controls above the unchanged map', () => {
        const panel = document.createElement('div');
        panel.className = 'LabyrinthPanel_labyrinthPanel__fixture';
        const entries = document.createElement('div');
        const column = document.createElement('div');
        column.className = 'LabyrinthPanel_activeRun__fixture';
        const gridContainer = document.createElement('div');
        gridContainer.className = 'LabyrinthPanel_gridContainer__fixture';
        const grid = document.createElement('div');
        gridContainer.append(grid);
        column.append(gridContainer);
        panel.append(entries, column);
        document.body.appendChild(panel);
        const rect = vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width: 350 });
        const findGrid = vi.spyOn(labyrinthClearRate, 'findRoomGridParent').mockReturnValue(grid);
        const findHost = vi.spyOn(labyrinthClearRate, 'findEntriesRowHost').mockReturnValue(entries);
        labyrinthClearRate.roomData = [
            [null, null],
            [null, null],
        ];
        labyrinthClearRate._tileControlsCollapsed = false;
        labyrinthClearRate.injectTileControls();
        labyrinthClearRate.injectTileControls();
        const controls = panel.querySelector('.mwi-labyrinth-tile-controls');
        // Its own row at the top of the panel, above the game's header, at every width: never a flex child of the
        // header row and never moved by the panel's width
        expect(controls.parentElement).toBe(panel);
        expect(controls.nextElementSibling).toBe(entries);
        expect(panel.firstElementChild).toBe(controls);
        expect(entries.children).toHaveLength(0);
        expect(gridContainer.children).toHaveLength(1);
        expect(gridContainer.firstElementChild).toBe(grid);
        expect(panel.querySelectorAll('.mwi-labyrinth-tile-controls')).toHaveLength(1);
        const pathGroup = controls.querySelector('.mwi-labyrinth-tile-controls-path-button').parentElement;
        expect(pathGroup.style.flexWrap).toBe('wrap');
        expect(Number.parseFloat(pathGroup.style.minWidth)).toBe(0);
        expect(grid.getAttribute('style')).toBeNull();
        rect.mockReturnValue({ width: 1000 });
        window.dispatchEvent(new Event('resize'));
        expect(controls.parentElement).toBe(panel);
        expect(controls.nextElementSibling).toBe(entries);
        labyrinthClearRate._detachTileControlsLayout?.();
        labyrinthClearRate._detachTileControlsLayout = null;
        panel.remove();
        rect.mockRestore();
        findGrid.mockRestore();
        findHost.mockRestore();
        labyrinthClearRate.roomData = null;
    });
});

describe('labyrinth toolbar placement above the header', () => {
    test('a bar left beside the map is not mistaken for a correctly placed one', () => {
        const panel = document.createElement('div');
        panel.className = 'LabyrinthPanel_labyrinthPanel__fixture';
        const entries = document.createElement('div');
        const column = document.createElement('div');
        const gridContainer = document.createElement('div');
        const grid = document.createElement('div');
        gridContainer.append(grid);
        column.append(gridContainer);
        panel.append(entries, column);
        document.body.appendChild(panel);
        const rect = vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width: 1000 });
        const findGrid = vi.spyOn(labyrinthClearRate, 'findRoomGridParent').mockReturnValue(grid);
        const findHost = vi.spyOn(labyrinthClearRate, 'findEntriesRowHost').mockReturnValue(entries);
        labyrinthClearRate.roomData = [[null, null]];
        labyrinthClearRate.injectTileControls();
        const controls = panel.querySelector('.mwi-labyrinth-tile-controls');
        expect(controls.nextElementSibling).toBe(entries);

        // A stranded bar sitting beside the map is replaced by the one above the header
        controls.remove();
        const stray = document.createElement('div');
        stray.className = 'mwi-labyrinth-tile-controls';
        column.insertBefore(stray, gridContainer);
        labyrinthClearRate.injectTileControls();
        const bars = panel.querySelectorAll('.mwi-labyrinth-tile-controls');
        expect(bars).toHaveLength(1);
        expect(bars[0].nextElementSibling).toBe(entries);

        labyrinthClearRate._detachTileControlsLayout?.();
        labyrinthClearRate._detachTileControlsLayout = null;
        panel.remove();
        rect.mockRestore();
        findGrid.mockRestore();
        findHost.mockRestore();
        labyrinthClearRate.roomData = null;
    });
});

describe('the game header keeps one arrangement whatever the toolbar shows', () => {
    let panel;
    let tabStrip;
    let tabPanel;
    let activeRun;
    let header;
    let left;
    let entries;
    let maxPath;
    let column;
    let grid;

    const build = ({ nextEntryInLeft = false } = {}) => {
        document.body.innerHTML = '';
        panel = document.createElement('div');
        panel.className = 'LabyrinthPanel_labyrinthPanel__fixture';
        header = document.createElement('div');
        header.className = 'LabyrinthPanel_chargeDisplay__fixture';
        header.style.display = 'flex';
        left = document.createElement('div');
        left.className = 'LabyrinthPanel_chargeLeft__fixture';
        entries = document.createElement('div');
        entries.textContent = '4 / 5 Entries';
        maxPath = document.createElement('div');
        maxPath.style.display = 'flex';
        maxPath.append('12 Max Path', document.createElement('button'));
        left.append(entries, maxPath);
        const next = document.createElement('div');
        next.textContent = 'Next Entry: 1d 23h';
        if (nextEntryInLeft) left.append(next);
        header.append(left);
        if (!nextEntryInLeft) header.append(next);
        column = document.createElement('div');
        grid = document.createElement('div');
        column.append(grid);
        // The game's real nesting: the tab strip and the tab panels are siblings inside the tabs component
        const tabsContainer = document.createElement('div');
        tabsContainer.className = 'LabyrinthPanel_tabsComponentContainer__fixture';
        const tabsComponent = document.createElement('div');
        tabsComponent.className = 'TabsComponent_tabsComponent__fixture';
        tabStrip = document.createElement('div');
        tabStrip.className = 'TabsComponent_tabsContainer__fixture';
        const panels = document.createElement('div');
        panels.className = 'TabsComponent_tabPanelsContainer__fixture';
        tabPanel = document.createElement('div');
        tabPanel.className = 'TabPanel_tabPanel__fixture';
        const labTab = document.createElement('div');
        labTab.className = 'LabyrinthPanel_labyrinthTab__fixture';
        activeRun = document.createElement('div');
        activeRun.className = 'LabyrinthPanel_activeRun__fixture';
        activeRun.append(header, column);
        labTab.append(activeRun);
        tabPanel.append(labTab);
        panels.append(tabPanel);
        tabsComponent.append(tabStrip, panels);
        tabsContainer.append(tabsComponent);
        panel.append(tabsContainer);
        document.body.appendChild(panel);
        vi.spyOn(labyrinthClearRate, 'findRoomGridParent').mockReturnValue(grid);
        labyrinthClearRate.roomData = [[null, null]];
        labyrinthClearRate._tileControlsCollapsed = false;
    };
    const shape = () => [
        [...activeRun.children].map((c) => c.className),
        [...header.children].map((c) => c.className || c.tagName),
        header.className,
        [...left.children].map((c) => c.textContent),
        left.className,
    ];

    afterEach(() => {
        labyrinthClearRate._detachTileControlsLayout?.();
        labyrinthClearRate._detachTileControlsLayout = null;
        vi.restoreAllMocks();
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._tileControlsCollapsed = undefined;
        labyrinthClearRate.tileCalcRunning = false;
        configMock.getSetting.mockImplementation(() => true);
    });

    test('the toolbar sits in the header row between Entries over Max Path and Next Entry, in every toolbar state', () => {
        build();
        labyrinthClearRate.injectTileControls();
        const bar = document.querySelector('.mwi-labyrinth-tile-controls');
        // In the game's header row, between the stack and the Next Entry side; inside the Labyrinth tab's panel and
        // never above the tab strip
        expect(bar.parentElement).toBe(header);
        expect(bar.previousElementSibling).toBe(left);
        expect(bar.nextElementSibling.textContent).toContain('Next Entry');
        expect(tabPanel.contains(bar)).toBe(true);
        expect(activeRun.firstElementChild).toBe(header);
        expect(header.nextElementSibling).toBe(column);
        expect(bar.style.flex).toBe('1 1 auto');
        expect(Number.parseFloat(bar.style.minWidth)).toBe(0);
        expect(header.classList.contains('mwi-labyrinth-header-row')).toBe(true);
        expect(panel.firstElementChild.className).toBe('LabyrinthPanel_tabsComponentContainer__fixture');
        expect(panel.querySelectorAll(':scope > .mwi-labyrinth-tile-controls')).toHaveLength(0);
        // Entries then Max Path, one under the other, in the row that holds only those two
        expect(left.classList.contains('mwi-labyrinth-header-stack')).toBe(true);
        expect(header.classList.contains('mwi-labyrinth-header-stack')).toBe(false);
        const first = shape();
        const states = [
            () => labyrinthClearRate.setTileStatus('x'.repeat(300)),
            () => labyrinthClearRate.setTileStatus('Path: 17 rooms'),
            () => {
                labyrinthClearRate.tileCalcRunning = true;
                labyrinthClearRate.syncTileCalcButton(11, 12);
            },
            () => {
                labyrinthClearRate.tileCalcRunning = false;
                labyrinthClearRate.syncTileCalcButton();
            },
            () => labyrinthClearRate.setPathButtonRunning(true),
            () => labyrinthClearRate.setPathButtonRunning(false),
            () => document.querySelector('.mwi-labyrinth-tile-controls-toggle').click(),
            () => document.querySelector('.mwi-labyrinth-tile-controls-toggle').click(),
            // The game re-renders and the toolbar is injected again
            () => labyrinthClearRate.injectTileControls(),
        ];
        for (const apply of states) {
            apply();
            expect(shape()).toEqual(first);
            expect(document.querySelectorAll('.mwi-labyrinth-tile-controls')).toHaveLength(1);
            const now = document.querySelector('.mwi-labyrinth-tile-controls');
            expect(now.parentElement).toBe(header);
            expect(now.previousElementSibling).toBe(left);
            expect(left.classList.contains('mwi-labyrinth-header-stack')).toBe(true);
            expect(tabPanel.contains(now)).toBe(true);
            expect(tabStrip.nextElementSibling.contains(now)).toBe(true);
            expect(panel.querySelectorAll(':scope > .mwi-labyrinth-tile-controls')).toHaveLength(0);
        }
        // The class is ours alone and goes with the toolbar's layout
        labyrinthClearRate._detachTileControlsLayout();
        labyrinthClearRate._detachTileControlsLayout = null;
        expect(left.classList.contains('mwi-labyrinth-header-stack')).toBe(false);
        expect(header.classList.contains('mwi-labyrinth-header-row')).toBe(false);
    });

    test('Next Entry joins the stack as its third row, by our classes alone, and the game node stays the game', () => {
        build();
        const next = header.lastElementChild;
        labyrinthClearRate.injectTileControls();
        // Column 1 is Entries, Max Path, then Next Entry; the toolbar is column 2 and nothing is left at the far right
        expect(next.textContent).toBe('Next Entry: 1d 23h');
        expect(next.classList.contains('mwi-labyrinth-header-next')).toBe(true);
        expect(left.classList.contains('mwi-labyrinth-header-stack')).toBe(true);
        expect(header.classList.contains('mwi-labyrinth-header-row')).toBe(true);
        expect([...left.children]).toEqual([entries, maxPath]);
        // The same node, live: the game updating its text is seen where it now sits
        next.textContent = 'Next Entry: 15h 52m';
        expect(header.lastElementChild).toBe(next);
        labyrinthClearRate._detachTileControlsLayout();
        labyrinthClearRate._detachTileControlsLayout = null;
        expect(next.classList.contains('mwi-labyrinth-header-next')).toBe(false);
    });

    describe('a toolbar already in place is not re-stacked on every message', () => {
        test('a second identical injection builds no new ResizeObserver and does not re-run stackHeaderRows', () => {
            const created = [];
            class CountingObserver {
                constructor(cb) {
                    created.push(cb);
                }
                observe() {}
                disconnect() {}
            }
            vi.stubGlobal('ResizeObserver', CountingObserver);
            try {
                build();
                labyrinthClearRate.injectTileControls();
                expect(created).toHaveLength(1);
                const stack = vi.spyOn(labyrinthClearRate, 'stackHeaderRows');
                const host = vi.spyOn(labyrinthClearRate, 'findEntriesRowHost');
                labyrinthClearRate.injectTileControls();
                labyrinthClearRate.injectTileControls();
                expect(stack).not.toHaveBeenCalled();
                expect(host).not.toHaveBeenCalled();
                expect(created).toHaveLength(1);
                // Still one toolbar, still stacked
                expect(document.querySelectorAll('.mwi-labyrinth-tile-controls')).toHaveLength(1);
                expect(left.classList.contains('mwi-labyrinth-header-stack')).toBe(true);
            } finally {
                vi.unstubAllGlobals();
            }
        });

        test('the header changing under it (a new sibling in the row) is stacked again', () => {
            build();
            labyrinthClearRate.injectTileControls();
            const extra = document.createElement('div');
            extra.textContent = 'Something new';
            header.append(extra);
            const stack = vi.spyOn(labyrinthClearRate, 'stackHeaderRows');
            labyrinthClearRate.injectTileControls();
            expect(stack).toHaveBeenCalledTimes(1);
            expect(extra.classList.contains('mwi-labyrinth-header-next')).toBe(true);
        });

        test('a stack row the game re-rendered is stacked again', () => {
            build();
            labyrinthClearRate.injectTileControls();
            const fresh = left.cloneNode(true);
            left.replaceWith(fresh);
            // The toolbar sits right after the stack, as the game's re-render left it
            fresh.after(document.querySelector('.mwi-labyrinth-tile-controls'));
            labyrinthClearRate.injectTileControls();
            expect(fresh.classList.contains('mwi-labyrinth-header-stack')).toBe(true);
        });
    });

    describe("the board shares the header's vertical space when nothing overlaps", () => {
        const box = (left, top, right, bottom) => ({
            left,
            top,
            right,
            bottom,
            width: right - left,
            height: bottom - top,
        });
        const rects = new Map();
        const place = (el, r) => {
            rects.set(el, r);
            el.getBoundingClientRect = () => rects.get(el) || box(0, 0, 0, 0);
        };
        let next;
        let bar;
        const setup = ({ gridLeft, gridRight, boardTop }) => {
            build();
            next = header.lastElementChild;
            labyrinthClearRate.injectTileControls();
            bar = document.querySelector('.mwi-labyrinth-tile-controls');
            place(header, box(0, 100, 800, 160));
            place(left, box(0, 100, 150, 145));
            place(next, box(0, 145, 150, 160));
            place(bar, box(160, 100, 800, 140));
            place(column, box(0, boardTop, 800, boardTop + 400));
            place(grid, box(gridLeft, boardTop, gridRight, boardTop + 400));
            window.dispatchEvent(new Event('resize'));
        };

        test('room to rise: the board is pulled up to the bottom of what it sits beside', () => {
            // Beside the toolbar only (left column ends at 150, board starts at 300): up to the toolbar's bottom
            setup({ gridLeft: 300, gridRight: 500, boardTop: 170 });
            expect(column.style.marginTop).toBe('-26px');
        });

        test('clear of both the column and the toolbar: up to the top of the header', () => {
            setup({ gridLeft: 820, gridRight: 1000, boardTop: 170 });
            expect(column.style.marginTop).toBe('-70px');
        });

        test('it moves again when the toolbar or the width changes', () => {
            setup({ gridLeft: 300, gridRight: 500, boardTop: 170 });
            place(bar, box(160, 100, 800, 120));
            labyrinthClearRate.setTileStatus('Path: 12 rooms');
            expect(column.style.marginTop).toBe('-46px');
            place(grid, box(100, 170, 500, 570));
            window.dispatchEvent(new Event('resize'));
            // Now it reaches under the column too: only up to the Next Entry row
            expect(column.style.marginTop).toBe('-6px');
        });

        test('overlapping the column or the toolbar leaves it where it is', () => {
            setup({ gridLeft: 100, gridRight: 500, boardTop: 164 });
            expect(column.style.marginTop).toBe('');
            setup({ gridLeft: 300, gridRight: 500, boardTop: 144 });
            expect(column.style.marginTop).toBe('');
        });

        test('teardown puts the margin back', () => {
            setup({ gridLeft: 300, gridRight: 500, boardTop: 170 });
            expect(column.style.marginTop).toBe('-26px');
            labyrinthClearRate._detachTileControlsLayout();
            labyrinthClearRate._detachTileControlsLayout = null;
            expect(column.style.marginTop).toBe('');
            // And no listener is left to set it again
            window.dispatchEvent(new Event('resize'));
            expect(column.style.marginTop).toBe('');
        });
    });

    test('a header row that also holds the Next Entry readout is not turned into a column', () => {
        build({ nextEntryInLeft: true });
        labyrinthClearRate.injectTileControls();
        expect(left.classList.contains('mwi-labyrinth-header-stack')).toBe(false);
        // Falls back to a row right above the charge display, still inside the tab
        expect(activeRun.firstElementChild.className).toBe('mwi-labyrinth-tile-controls');
        expect(tabPanel.contains(activeRun.firstElementChild)).toBe(true);
    });

    test('the summary line is a fixed one-line row ahead of the progress bar, never over it', () => {
        build();
        labyrinthClearRate.injectTileControls();
        const status = document.querySelector('.mwi-labyrinth-tile-controls-status');
        const bar = document.querySelector('.mwi-labyrinth-tile-controls-bar').parentElement;
        labyrinthClearRate.setTileStatus('y'.repeat(500));
        expect(status.nextElementSibling).toBe(bar);
        expect(status.style.height).toBe('13px');
        expect(status.style.overflow).toBe('hidden');
        expect(status.style.position).toBe('');
        expect(bar.style.flex).toBe('1 1 100%');
    });

    test('the fixed widths hold the longest labels, two-digit coordinates and counts included', () => {
        // Bold 11 px text runs about 6.4 px a character; each button also has 16 px of padding
        const fits = (label, width) => label.length * 6.4 + 16 <= width;
        for (const label of [
            'Next ▸ shroud 12,12',
            'Next ▸ queue 12,12',
            'Next ▸ pick 12,12',
            'Use beacon ▸ 12,12',
            'Beacon room 12,12',
            'Beacon ▸ later',
            'No beacons planned',
        ]) {
            expect(fits(label, 140)).toBe(true);
        }
        expect(fits('Cancel 11/12', 96)).toBe(true);
        expect(fits('Cancel 64/64', 96)).toBe(true);
        expect(fits('Path (waiting...)', 126)).toBe(true);
    });
});

/**
 * Auto-path: a path shown on the map is worked out again by itself once a
 * beacon reveals rooms, once per reveal burst.
 */
describe('auto-path after a beacon reveal', () => {
    const revealedRoom = { roomType: '/labyrinth_room_types/combat' };
    let pathSpy;
    let tileSpy;

    const setSettings = ({ autoPath = true, onReveal = true } = {}) =>
        configMock.getSetting.mockImplementation((key) => {
            if (key === 'labyrinthAutoPath') return autoPath;
            if (key === 'labyrinthAutoPathOnReveal') return onReveal;
            return false;
        });

    /**
     * A labyrinth update for floor 3 with `revealed` rooms lit and `beacons` left in the run, on the
     * captured message (flat beaconItemHrid/beaconCount); null beacons drops the stock fields
     */
    const update = (revealed, beacons, floor = 3) => {
        const flat = Array.from({ length: 16 }, (_, i) => (i < revealed ? revealedRoom : null));
        const roomData = [flat.slice(0, 4), flat.slice(4, 8), flat.slice(8, 12), flat.slice(12, 16)];
        const labyrinth = { ...buildLabyrinthUpdated('entry').labyrinth, currentFloor: floor, roomData };
        if (beacons == null) {
            delete labyrinth.beaconItemHrid;
            delete labyrinth.beaconCount;
        } else {
            labyrinth.beaconCount = beacons;
        }
        return { labyrinth };
    };

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
        setSettings();
        pathSpy = vi.spyOn(labyrinthClearRate, 'runPathCalculation').mockResolvedValue(undefined);
        tileSpy = vi.spyOn(labyrinthClearRate, 'runTileCalculation').mockResolvedValue(undefined);
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate.pathCalcRunning = false;
        labyrinthClearRate._pathQueued = false;
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate.onLabyrinthUpdated(update(1, 3));
    });

    afterEach(() => {
        labyrinthClearRate.cancelAutoPath();
        clearTimeout(labyrinthClearRate.pruneTileTimer);
        clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.pruneTileTimer = null;
        labyrinthClearRate.autoTileTimer = null;
        pathSpy.mockRestore();
        tileSpy.mockRestore();
        vi.useRealTimers();
        configMock.getSetting.mockImplementation(() => true);
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate._pathQueued = false;
        document.body.innerHTML = '';
    });

    test('a beacon reveal re-paths once, however many updates the reveal arrives in', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        labyrinthClearRate.onLabyrinthUpdated(update(12, 2));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).toHaveBeenCalledTimes(1);
    });

    test('two beacons far enough apart re-path twice', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        vi.advanceTimersByTime(2000);
        labyrinthClearRate.onLabyrinthUpdated(update(14, 1));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).toHaveBeenCalledTimes(2);
    });

    test('with the toggle off nothing runs', () => {
        setSettings({ autoPath: false });
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('turned off while a re-path is pending, it does not run', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        setSettings({ autoPath: false });
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('with no path on the map yet, a beacon reveal still works one out', () => {
        labyrinthClearRate.clearPathOverlays();
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).toHaveBeenCalledTimes(1);
    });

    test('with no path on the map and Auto-path off, nothing runs', () => {
        setSettings({ autoPath: false });
        labyrinthClearRate.clearPathOverlays();
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('a reveal that spent no beacon (a cleared room) does not re-path with the reveal option off', () => {
        setSettings({ onReveal: false });
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('a reveal that spent no beacon re-paths once with the reveal option on', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        labyrinthClearRate.onLabyrinthUpdated(update(6, 3));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).toHaveBeenCalledTimes(1);
    });

    test('the reveal option needs Auto-path itself: with Auto-path off a room-clear reveal does nothing', () => {
        setSettings({ autoPath: false, onReveal: true });
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('a reveal path queued behind a room calculation is dropped if the option goes off before it drains', async () => {
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        labyrinthClearRate.tileCalcRunning = true;
        vi.advanceTimersByTime(2000);
        expect(labyrinthClearRate._pathQueued).toBe(true);
        expect(labyrinthClearRate._pathQueuedAuto).toBe(true);

        setSettings({ onReveal: false });
        tileSpy.mockRestore();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate.roomData = null; // a pass with nothing to calculate settles the queue
        await labyrinthClearRate.runTileCalculation();

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('the setting-change withdrawal drops a queued reveal path, not a beacon or manual one', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        labyrinthClearRate.tileCalcRunning = true;
        vi.advanceTimersByTime(2000);
        labyrinthClearRate.withdrawRevealAutoPath();
        expect(labyrinthClearRate._pathQueued).toBe(false);

        labyrinthClearRate.onLabyrinthUpdated(update(9, 2));
        vi.advanceTimersByTime(2000);
        expect(labyrinthClearRate._pathQueued).toBe(true);
        labyrinthClearRate.withdrawRevealAutoPath();
        expect(labyrinthClearRate._pathQueued).toBe(true);

        labyrinthClearRate.cancelAutoPath();
        labyrinthClearRate._pathQueued = true; // a Path press
        labyrinthClearRate._pathQueuedAuto = false;
        labyrinthClearRate.withdrawRevealAutoPath();
        expect(labyrinthClearRate._pathQueued).toBe(true);
    });

    test('a beacon absorbed into a queued reveal path makes it a beacon path the reveal option cannot withdraw', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        labyrinthClearRate.tileCalcRunning = true;
        vi.advanceTimersByTime(2000);
        expect(labyrinthClearRate._pathQueuedReason).toBe('reveal');

        labyrinthClearRate.onLabyrinthUpdated(update(9, 2));
        vi.advanceTimersByTime(2000);
        expect(labyrinthClearRate._pathQueuedReason).toBe('beacon');

        setSettings({ onReveal: false });
        labyrinthClearRate.withdrawRevealAutoPath();
        expect(labyrinthClearRate._pathQueued).toBe(true);
        expect(labyrinthClearRate.revealQueueWithdrawn()).toBe(false);
    });

    test('a beacon still re-paths with the reveal option off', () => {
        setSettings({ onReveal: false });
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).toHaveBeenCalledTimes(1);
    });

    test('turning the reveal option off drops a pending reveal re-path but not a beacon one', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(5, 3));
        setSettings({ onReveal: false });
        vi.advanceTimersByTime(2000);
        expect(pathSpy).not.toHaveBeenCalled();

        setSettings({ onReveal: true });
        labyrinthClearRate.onLabyrinthUpdated(update(8, 3));
        labyrinthClearRate.onLabyrinthUpdated(update(12, 2));
        setSettings({ onReveal: false });
        vi.advanceTimersByTime(2000);
        expect(pathSpy).toHaveBeenCalledTimes(1);
    });

    test('real messages: the room clear that lights two rooms re-paths only with the reveal option, a beacon always', () => {
        const run = (name, opts) => {
            setSettings(opts);
            labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('entry'));
            labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated(name));
            vi.advanceTimersByTime(2000);
        };
        run('roomClearReveal', { onReveal: false });
        expect(pathSpy).not.toHaveBeenCalled();

        labyrinthClearRate.roomData = null;
        run('roomClearReveal', { onReveal: true });
        expect(pathSpy).toHaveBeenCalledTimes(1);

        pathSpy.mockClear();
        labyrinthClearRate.roomData = null;
        setSettings({ onReveal: false });
        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('torchSpent'));
        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('beaconReveal'));
        vi.advanceTimersByTime(2000);
        expect(pathSpy).toHaveBeenCalledTimes(1);
    });

    test('a room calculation in progress gets the path queued behind it, not run beside it', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        labyrinthClearRate.tileCalcRunning = true;
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
        expect(labyrinthClearRate._pathQueued).toBe(true);
    });

    test('turning Auto-path off withdraws a path it already queued behind a room calculation', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        labyrinthClearRate.tileCalcRunning = true;
        vi.advanceTimersByTime(2000);
        expect(labyrinthClearRate._pathQueued).toBe(true);

        // What the toggle does when switched off
        setSettings({ autoPath: false });
        labyrinthClearRate.cancelAutoPath();

        // Nothing left for the calculation's completion to start
        expect(labyrinthClearRate._pathQueued).toBe(false);
    });

    test('a Path press already queued is not withdrawn by Auto-path going off', () => {
        labyrinthClearRate.tileCalcRunning = true;
        labyrinthClearRate._pathQueued = true; // the press, waiting on the calculation
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        vi.advanceTimersByTime(2000);

        setSettings({ autoPath: false });
        labyrinthClearRate.cancelAutoPath();

        expect(labyrinthClearRate._pathQueued).toBe(true);
    });

    test('a Path press while Auto-path is waiting makes the wait its own', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        labyrinthClearRate.tileCalcRunning = true;
        vi.advanceTimersByTime(2000);
        pathSpy.mockRestore();

        labyrinthClearRate.runPathCalculation();
        // Not read as the second press that cancels a wait...
        expect(labyrinthClearRate._pathQueued).toBe(true);
        // ...and no longer Auto-path's to withdraw
        labyrinthClearRate.cancelAutoPath();
        expect(labyrinthClearRate._pathQueued).toBe(true);
    });

    test('cancelling the room calculation withdraws a pending re-path', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        labyrinthClearRate.tileCalcRunning = true;
        labyrinthClearRate.cancelTileCalculation();
        labyrinthClearRate.tileCalcRunning = false;
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('a character switch before it fires drops it', async () => {
        const dm = await import('../../core/data-manager.js');
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2));
        dm.default.getCurrentCharacterId.mockReturnValue('someone-else');
        vi.advanceTimersByTime(2000);
        dm.default.getCurrentCharacterId.mockReturnValue('me');

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('a new floor is not a reveal', () => {
        labyrinthClearRate.onLabyrinthUpdated(update(8, 2, 4));
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('isBeaconReveal: rooms revealed and a beacon spent; without the stock, two rooms at once', () => {
        expect(isBeaconReveal({ revealed: 1, beacons: 3 }, { revealed: 9, beacons: 2 })).toBe(true);
        expect(isBeaconReveal({ revealed: 1, beacons: 3 }, { revealed: 9, beacons: 3 })).toBe(false);
        expect(isBeaconReveal({ revealed: 9, beacons: 3 }, { revealed: 9, beacons: 2 })).toBe(false);
        expect(isBeaconReveal({ revealed: 1, beacons: null }, { revealed: 2, beacons: null })).toBe(false);
        expect(isBeaconReveal({ revealed: 1, beacons: null }, { revealed: 3, beacons: 2 })).toBe(true);
        expect(isBeaconReveal(null, { revealed: 3, beacons: 2 })).toBe(false);
    });

    test('the real messages: a room clear that lights two rooms is no beacon, a beacon is', () => {
        const snap = (name) => labyrinthClearRate.revealSnapshot(...snapArgs(name));
        const snapArgs = (name) => {
            const { labyrinth } = buildLabyrinthUpdated(name);
            return [labyrinth.roomData, labyrinth];
        };
        expect(isBeaconReveal(snap('entry'), snap('roomClearReveal'))).toBe(false);
        expect(isBeaconReveal(snap('torchSpent'), snap('beaconReveal'))).toBe(true);
    });

    test('a run is scoped by the same name across the nanosecond and millisecond startedAt', () => {
        const scope = (name) => outcomeMethods.outcomeScope(buildLabyrinthUpdated(name).labyrinth);
        expect(scope('entry')).toBe(scope('roomClearReveal'));
    });
});

/**
 * The Next step waits for the re-path a reveal sets off, instead of offering the plan drawn before the reveal.
 * Every way the wait can end must give the button back.
 */
describe('Next step holds for the re-path after a reveal', () => {
    const revealedRoom = { roomType: '/labyrinth_room_types/combat' };
    const HELD = 'Next (pathing…)';
    let pathSpy;
    let tileSpy;
    let onReveal;

    const setSettings = ({ autoPath = true, reveal = true } = {}) => {
        onReveal = reveal;
        configMock.getSetting.mockImplementation((key) => {
            if (key === 'labyrinthAutoPath') return autoPath;
            if (key === 'labyrinthAutoPathOnReveal') return reveal;
            if (key === 'labyrinthPathStepper') return true;
            return false;
        });
    };

    const update = (revealed, floor = 3) => {
        const flat = Array.from({ length: 16 }, (_, i) => (i < revealed ? revealedRoom : null));
        const roomData = [flat.slice(0, 4), flat.slice(4, 8), flat.slice(8, 12), flat.slice(12, 16)];
        return { labyrinth: { ...buildLabyrinthUpdated('entry').labyrinth, currentFloor: floor, roomData } };
    };

    const nextButton = () => document.querySelector('.mwi-labyrinth-step-next');
    const beaconButton = () => document.querySelector('.mwi-labyrinth-step-beacon');

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML =
            '<button class="mwi-labyrinth-tile-controls-path-button">Path</button>' +
            '<button class="mwi-labyrinth-tile-controls-beacon-button">Beacons</button>';
        setSettings();
        pathSpy = vi.spyOn(labyrinthClearRate, 'runPathCalculation').mockResolvedValue(undefined);
        tileSpy = vi.spyOn(labyrinthClearRate, 'runTileCalculation').mockResolvedValue(undefined);
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate.pathCalcRunning = false;
        labyrinthClearRate._pathQueued = false;
        labyrinthClearRate._pathQueuedAuto = false;
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate.syncStepButtons();
        labyrinthClearRate.onLabyrinthUpdated(update(1));
        // The plan drawn before the reveal
        labyrinthClearRate.storeShroudStepPlan(4, [1], [0, 1, 2]);
    });

    afterEach(() => {
        labyrinthClearRate.cancelAutoPath();
        labyrinthClearRate.clearStepHold();
        clearTimeout(labyrinthClearRate.pruneTileTimer);
        clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.pruneTileTimer = null;
        labyrinthClearRate.autoTileTimer = null;
        labyrinthClearRate.disposeStepper();
        pathSpy.mockRestore();
        tileSpy.mockRestore();
        vi.useRealTimers();
        configMock.getSetting.mockImplementation(() => true);
        dataManagerMock.getCurrentCharacterId.mockReturnValue('me');
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate.pathCalcRunning = false;
        labyrinthClearRate._pathQueued = false;
        labyrinthClearRate._pathQueuedAuto = false;
        document.body.innerHTML = '';
    });

    const reveal = () => labyrinthClearRate.onLabyrinthUpdated(update(5));

    test('before any reveal the button is not held', () => {
        expect(nextButton().textContent).not.toBe(HELD);
    });

    test('a reveal greys Next, names the wait and a press queues nothing', async () => {
        const press = vi.spyOn(labyrinthClearRate.getStepper(), 'press');
        reveal();

        expect(nextButton().textContent).toBe(HELD);
        expect(nextButton().style.opacity).toBe('0.6');
        expect(nextButton().dataset.stepAction).toBe('none');
        expect(nextButton().title).toMatch(/waiting for the path/i);

        nextButton().click();
        await vi.advanceTimersByTimeAsync(0);
        expect(press).not.toHaveBeenCalled();
        expect(pathSpy).not.toHaveBeenCalled();
        // The stepper itself finds no plan while held, so a press already under way stops too
        expect(labyrinthClearRate.getStepper().describe('route').action).toBe('none');
    });

    test('the Beacon button is not held', () => {
        const before = beaconButton().textContent;
        reveal();
        expect(beaconButton().textContent).toBe(before);
        expect(beaconButton().textContent).not.toBe(HELD);
    });

    test('a re-path that stores its plan gives Next back', async () => {
        pathSpy.mockImplementation(async () => {
            labyrinthClearRate.pathCalcRunning = true;
            labyrinthClearRate.setPathButtonRunning(true);
            await Promise.resolve();
            // Still held while the run is in flight, with the new plan stored
            labyrinthClearRate.storeShroudStepPlan(4, [2], [0, 2, 3]);
            expect(nextButton().textContent).toBe(HELD);
            labyrinthClearRate.pathCalcRunning = false;
            labyrinthClearRate.setPathButtonRunning(false);
        });
        reveal();
        expect(nextButton().textContent).toBe(HELD);
        await vi.advanceTimersByTimeAsync(2000);

        expect(pathSpy).toHaveBeenCalledTimes(1);
        expect(nextButton().textContent).not.toBe(HELD);
        expect(labyrinthClearRate._stepPlanStale).toBeNull();
    });

    test('a real Path run that ends with no route (no grid on screen) gives Next back', async () => {
        pathSpy.mockRestore();
        reveal();
        expect(nextButton().textContent).toBe(HELD);
        await vi.advanceTimersByTimeAsync(2000);

        expect(nextButton().textContent).not.toBe(HELD);
    });

    test('a reveal landing while a re-path runs keeps the hold until the next one ends', async () => {
        pathSpy.mockImplementation(async () => {
            labyrinthClearRate.pathCalcRunning = true;
            labyrinthClearRate.setPathButtonRunning(true);
            // Another reveal arrives while the run is out simulating
            labyrinthClearRate.onLabyrinthUpdated(update(9));
            labyrinthClearRate.storeShroudStepPlan(4, [2], [0, 2]);
            labyrinthClearRate.pathCalcRunning = false;
            labyrinthClearRate.setPathButtonRunning(false);
        });
        reveal();
        await vi.advanceTimersByTimeAsync(900);
        expect(pathSpy).toHaveBeenCalledTimes(1);
        // The second reveal's re-path is still to come
        expect(nextButton().textContent).toBe(HELD);

        pathSpy.mockImplementation(async () => {});
        await vi.advanceTimersByTimeAsync(2000);
        expect(pathSpy).toHaveBeenCalledTimes(2);
    });

    test('cancelling the pending re-path gives Next back on the old plan', () => {
        reveal();
        labyrinthClearRate.cancelAutoPath();

        expect(nextButton().textContent).not.toBe(HELD);
        expect(labyrinthClearRate._shroudStepPlan).not.toBeNull();
    });

    test('a floor change drops the hold', () => {
        reveal();
        expect(nextButton().textContent).toBe(HELD);
        labyrinthClearRate.onLabyrinthUpdated(update(2, 4));

        expect(nextButton().textContent).not.toBe(HELD);
        expect(labyrinthClearRate._stepPlanStale).toBeNull();
    });

    test('a character swap drops the hold', () => {
        reveal();
        dataManagerMock.getCurrentCharacterId.mockReturnValue('other');
        expect(labyrinthClearRate.describeNextStep().label).not.toBe(HELD);
        // And the timer finding the swap clears the mark and repaints
        vi.advanceTimersByTime(2000);
        expect(labyrinthClearRate._stepPlanStale).toBeNull();
        expect(nextButton().textContent).not.toBe(HELD);
    });

    test('turning Path on reveal off mid-wait gives Next back at once', () => {
        reveal();
        expect(nextButton().textContent).toBe(HELD);
        setSettings({ reveal: false });
        // What the setting watcher runs
        labyrinthClearRate.withdrawRevealAutoPath();
        labyrinthClearRate.settleStepHold();

        expect(nextButton().textContent).not.toBe(HELD);
        vi.advanceTimersByTime(2000);
        expect(pathSpy).not.toHaveBeenCalled();
    });

    test('turning Auto-path off before the timer fires gives Next back', () => {
        reveal();
        setSettings({ autoPath: false });
        vi.advanceTimersByTime(2000);

        expect(pathSpy).not.toHaveBeenCalled();
        expect(nextButton().textContent).not.toBe(HELD);
    });

    test('with Path on reveal off nothing is held', () => {
        setSettings({ reveal: false });
        reveal();

        expect(onReveal).toBe(false);
        expect(nextButton().textContent).not.toBe(HELD);
        expect(labyrinthClearRate._stepPlanStale).toBeNull();
    });

    test('a re-path waiting behind a room calculation holds until Path is pressed again to withdraw it', async () => {
        pathSpy.mockRestore();
        labyrinthClearRate.tileCalcRunning = true;
        reveal();
        vi.advanceTimersByTime(900);
        expect(labyrinthClearRate._pathQueued).toBe(true);
        expect(nextButton().textContent).toBe(HELD);

        // The first press makes the automatic wait the press's own, the second withdraws it
        await labyrinthClearRate.runPathCalculation();
        expect(nextButton().textContent).toBe(HELD);
        await labyrinthClearRate.runPathCalculation();
        expect(labyrinthClearRate._pathQueued).toBe(false);
        expect(nextButton().textContent).not.toBe(HELD);
    });

    test('a hold whose re-path never finishes lets go after the time limit', async () => {
        reveal();
        labyrinthClearRate.pathCalcRunning = true; // a run that never ends
        vi.advanceTimersByTime(900);
        expect(nextButton().textContent).toBe(HELD);
        await vi.advanceTimersByTimeAsync(120000);

        expect(nextButton().textContent).not.toBe(HELD);
        expect(labyrinthClearRate._stepPlanStale).toBeNull();
    });

    test('turning the stepper off drops the hold with the rest of its state', () => {
        reveal();
        labyrinthClearRate.disposeStepper();
        expect(labyrinthClearRate._stepPlanStale).toBeNull();
        expect(labyrinthClearRate._stepHoldTimer).toBeNull();
    });
});

describe('labyrinth toolbar layout', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        const parent = document.createElement('div');
        for (let i = 0; i < 4; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        const wrapper = document.createElement('div');
        wrapper.appendChild(parent);
        document.body.appendChild(wrapper);
        labyrinthClearRate.roomData = [
            [null, null],
            [null, null],
        ];
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._tileControlsCollapsed = false;
        configMock.getSetting.mockImplementation(
            (key) => key === 'labyrinthRoomDistribution' || key === 'labyrinthGridScaleControl'
        );
    });

    afterEach(() => {
        labyrinthClearRate.closeTileSettings();
        labyrinthClearRate._detachTileControlsLayout?.();
        labyrinthClearRate._detachTileControlsLayout = null;
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._tileControlsCollapsed = undefined;
        configMock.getSetting.mockImplementation(() => true);
        settings.map.clear();
    });

    const q = (suffix) => document.querySelector(`.mwi-labyrinth-tile-controls-${suffix}`);
    const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const panel = () => q('settings-panel');
    const open = () => panel().style.display !== 'none';

    test('main row: Labyrinth, then Path, Beacons, Clear and the gear in clusters; the summary on its own line, the bar below', () => {
        labyrinthClearRate.injectTileControls();

        const clusters = [...document.querySelectorAll('.mwi-labyrinth-tile-controls-cluster')];
        expect(clusters).toHaveLength(4);
        expect(clusters[0].contains(q('path-button'))).toBe(true);
        expect(clusters[0].contains(q('path-unknown'))).toBe(true);
        expect(clusters[1].contains(q('beacon-button'))).toBe(true);
        expect(clusters[1].contains(q('beacon-plan-for'))).toBe(true);
        expect(clusters[1].contains(q('beacon-auto'))).toBe(true);
        expect(clusters[2].contains(q('clear-button'))).toBe(true);
        expect(clusters[3].contains(q('settings-button'))).toBe(true);
        expect(before(q('toggle'), clusters[0])).toBe(true);

        // The summary follows the gear in the same row container, the bar after it
        expect(q('row-break')).toBeNull();
        expect(before(clusters[3], q('status'))).toBe(true);
        expect(before(q('status'), q('bar'))).toBe(true);
        expect(q('status').parentElement).toBe(clusters[3].parentElement);
        // Its own line, never part of the bar's width: a summary of any length leaves every control where it was
        expect(q('status').style.flex).toBe('1 1 100%');
        expect(q('status').style.width).toBe('0px');
        expect(q('status').style.whiteSpace).toBe('nowrap');
        // The line is kept while empty (open, desktop), so the first summary does not push the map down
        expect(q('status').style.display).toBe('');
        labyrinthClearRate.setTileStatus('Path: 12 rooms');
        expect(q('status').style.display).toBe('');
        expect(q('status').title).toBe('Path: 12 rooms');
        labyrinthClearRate.setTileStatus('');
        expect(q('status').style.display).toBe('');
        expect(q('status').title).toBe('');
        // Collapsed, an empty line takes no room; a summary still shows
        q('toggle').click();
        expect(q('status').style.display).toBe('none');
        labyrinthClearRate.setTileStatus('Path: 12 rooms');
        expect(q('status').style.display).toBe('');
        labyrinthClearRate.setTileStatus('');
        q('toggle').click();
        expect(q('status').style.display).toBe('');
        expect(clusters[3].parentElement.contains(q('auto-toggle'))).toBe(true);
        expect(panel().contains(q('auto-toggle'))).toBe(true);
    });

    test('the gear panel holds precision, Uncapped, Size, the auto toggles and Spread last', () => {
        labyrinthClearRate.injectTileControls();
        const p = panel();

        for (const suffix of ['precision', 'uncapped', 'auto-toggle', 'auto-path-toggle']) {
            expect(p.contains(q(suffix))).toBe(true);
        }
        expect(p.querySelector('.mwi-labyrinth-grid-scale')).not.toBeNull();
        expect(p.lastElementChild.textContent).toBe('Spread');
        expect(p.lastElementChild.title).toContain('Histogram');
        // Nothing of it on the main row (the gear's cluster holds the panel itself)
        expect(
            [...document.querySelectorAll('.mwi-labyrinth-tile-controls-cluster')]
                .slice(0, 3)
                .some((c) => c.textContent.includes('Spread'))
        ).toBe(false);
    });

    test('the gear opens and closes the panel; a second press, Esc and an outside click all close it', () => {
        labyrinthClearRate.injectTileControls();
        const gear = q('settings-button');
        expect(open()).toBe(false);
        expect(gear.getAttribute('aria-expanded')).toBe('false');

        gear.click();
        expect(open()).toBe(true);
        expect(gear.getAttribute('aria-expanded')).toBe('true');
        gear.click();
        expect(open()).toBe(false);

        gear.click();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(open()).toBe(false);

        gear.click();
        // A press inside the panel keeps it open
        q('precision').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        expect(open()).toBe(true);
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        expect(open()).toBe(false);
    });

    test('the moved controls work from inside the panel', () => {
        labyrinthClearRate.injectTileControls();
        q('settings-button').click();

        const autoPath = q('auto-path-toggle');
        expect(autoPath.textContent).toBe('Enable auto-path');
        autoPath.click();
        expect(configMock.setSetting).toHaveBeenCalledWith('labyrinthAutoPath', true);

        const size = panel().querySelector('.mwi-labyrinth-grid-scale');
        size.querySelector('[data-role="larger"]').click();
        expect(settings.map.get('labyrinthGridScale')).toBe(1.25);

        const uncapped = q('uncapped');
        uncapped.click();
        expect(settings.map.get('labyrinthSimCaps')).toBe('precision');
    });

    describe('the step buttons follow labyrinthPathStepper', () => {
        const watcher = () => settingWatchers.find((w) => w.key === 'labyrinthPathStepper');
        const flip = (on) => {
            configMock.getSetting.mockImplementation(
                (key) => key === 'labyrinthRoomDistribution' || (key === 'labyrinthPathStepper' && on)
            );
            watcher().cb(on);
        };

        beforeEach(() => {
            settingWatchers.length = 0;
            labyrinthClearRate.watchHalfSettings();
        });

        afterEach(() => {
            labyrinthClearRate._settingUnsubs?.forEach((unsub) => unsub());
            labyrinthClearRate._settingUnsubs = null;
            labyrinthClearRate.disposeStepper();
        });

        test('on, the Next and Beacon buttons sit beside Path and Beacons and say there is no plan yet', () => {
            flip(true);
            labyrinthClearRate.injectTileControls();
            flip(true);
            const next = document.querySelectorAll('.mwi-labyrinth-step-next');
            const beacon = document.querySelectorAll('.mwi-labyrinth-step-beacon');
            expect(next).toHaveLength(1);
            expect(beacon).toHaveLength(1);
            // One fixed width for both, whatever the label says, so nothing beside them moves between presses
            expect(next[0].style.width).toBe('140px');
            expect(beacon[0].style.width).toBe(next[0].style.width);
            expect(next[0].style.boxSizing).toBe('border-box');
            // Path, then Next; Beacons, then Beacon
            expect(next[0].previousElementSibling).toBe(q('path-button'));
            expect(beacon[0].previousElementSibling).toBe(q('beacon-button'));
            expect(next[0].title).toContain('Press to draw the route first');
            expect(next[0].textContent).toMatch(/^Next ▸/);
            expect(beacon[0].title).toContain('Press Beacons first');
            // The two buttons it replaced are gone, and one left by an older build is removed
            expect(document.querySelector('.mwi-labyrinth-step-route')).toBeNull();
            expect(document.querySelector('.mwi-labyrinth-step-shroud')).toBeNull();
            const stale = document.createElement('button');
            stale.className = 'mwi-labyrinth-step-shroud';
            q('path-button').after(stale);
            labyrinthClearRate.syncStepButtons();
            expect(document.querySelector('.mwi-labyrinth-step-shroud')).toBeNull();
            expect(document.querySelectorAll('.mwi-labyrinth-step-next')).toHaveLength(1);
        });

        test('off, both are removed, and the plans with them', () => {
            flip(true);
            labyrinthClearRate.injectTileControls();
            labyrinthClearRate._shroudStepPlan = { floor: 1, targets: [] };
            flip(false);
            expect(document.querySelector('.mwi-labyrinth-step-next')).toBeNull();
            expect(document.querySelector('.mwi-labyrinth-step-beacon')).toBeNull();
            expect(labyrinthClearRate._stepper).toBeNull();
        });

        test('the settings panel switch turns them off and on, and follows a change made on the Settings page', () => {
            flip(true);
            labyrinthClearRate.injectTileControls();
            const sw = q('step-buttons');
            expect(sw.textContent).toBe('Step buttons: on');
            configMock.setSetting.mockImplementation((key, value) => flip(value));
            sw.click();
            expect(configMock.setSetting).toHaveBeenCalledWith('labyrinthPathStepper', false);
            expect(sw.textContent).toBe('Step buttons: off');
            expect(sw.getAttribute('aria-pressed')).toBe('false');
            expect(document.querySelector('.mwi-labyrinth-step-next')).toBeNull();
            expect(document.querySelector('.mwi-labyrinth-step-beacon')).toBeNull();
            sw.click();
            expect(sw.textContent).toBe('Step buttons: on');
            expect(document.querySelectorAll('.mwi-labyrinth-step-next')).toHaveLength(1);
            // Turned off from the Settings page while the panel is up
            flip(false);
            expect(sw.textContent).toBe('Step buttons: off');
            configMock.setSetting.mockReset();
        });

        test('the toolbar holds its layout: fixed-size buttons and a one-line status in every state', () => {
            flip(true);
            labyrinthClearRate.injectTileControls();
            const fixed = (el) => ({
                width: el.style.width,
                flex: el.style.flex,
                boxSizing: el.style.boxSizing,
                overflow: el.style.overflow,
                textOverflow: el.style.textOverflow,
                whiteSpace: el.style.whiteSpace,
            });
            const next = document.querySelector('.mwi-labyrinth-step-next');
            const beacon = document.querySelector('.mwi-labyrinth-step-beacon');
            const path = q('path-button');
            const calc = q('button');
            const toggle = q('toggle');
            const status = q('status');
            const all = () => [next, beacon, path, calc, toggle].map(fixed);
            const before = all();
            for (const f of before) {
                expect(f.width).toMatch(/^\d+px$/);
                expect(f.boxSizing).toBe('border-box');
                expect(f.overflow).toBe('hidden');
                expect(f.textOverflow).toBe('ellipsis');
                expect(f.whiteSpace).toBe('nowrap');
                expect(f.flex).toMatch(/^0 0 auto/);
            }
            const labels = new Set();
            const note = () => {
                labels.add(`${next.textContent}|${beacon.textContent}|${path.textContent}|${calc.textContent}`);
                expect(all()).toEqual(before);
                expect(status.style.height).toBe('13px');
                expect(status.style.whiteSpace).toBe('nowrap');
            };
            note();
            // Next and Beacon labels as plans come and go
            labyrinthClearRate._beaconPlanCells = { fills: [], centers: [{ idx: 1, later: true, watch: [] }] };
            note();
            labyrinthClearRate.clearBeaconOverlays();
            note();
            labyrinthClearRate.currentFloor = 4;
            labyrinthClearRate.storeShroudStepPlan(8, [10], [10, 20]);
            note();
            // Path: running, waiting, idle
            labyrinthClearRate.setPathButtonRunning(true);
            expect(path.textContent).toBe('Pathing...');
            note();
            labyrinthClearRate.setPathButtonRunning(false);
            labyrinthClearRate._pathQueued = true;
            labyrinthClearRate.setPathButtonRunning(false);
            expect(path.textContent).toBe('Path (waiting...)');
            note();
            labyrinthClearRate._pathQueued = false;
            labyrinthClearRate.setPathButtonRunning(false);
            // Calc: running with progress, idle, hidden by auto-calc (kept in place, not removed)
            labyrinthClearRate.tileCalcRunning = true;
            labyrinthClearRate.syncTileCalcButton(64, 64);
            expect(calc.textContent).toBe('Cancel 64/64');
            note();
            labyrinthClearRate.tileCalcRunning = false;
            labyrinthClearRate.syncTileCalcButton();
            note();
            configMock.getSetting.mockImplementation((key) => key === 'labyrinthAutoCalcTiles');
            labyrinthClearRate.syncTileCalcButton();
            expect(calc.style.visibility).toBe('hidden');
            expect(calc.style.display).not.toBe('none');
            note();
            // Collapsing swaps the toggle's glyph and the Calc label
            q('toggle').click();
            note();
            q('toggle').click();
            // A long or short summary never changes the line's height
            labyrinthClearRate.setTileStatus('x'.repeat(400));
            note();
            labyrinthClearRate.setTileStatus('');
            note();
            // The labels really did change across those states
            expect(labels.size).toBeGreaterThan(4);
            // The whole text stays reachable in the hover
            labyrinthClearRate.setTileStatus('Shrouded room 2,1');
            expect(status.title).toBe('Shrouded room 2,1');
        });

        test('drawing or clearing a plan redraws the label without a click', () => {
            flip(true);
            labyrinthClearRate.injectTileControls();
            const label = () => document.querySelector('.mwi-labyrinth-step-beacon').title;
            expect(label()).toContain('Press Beacons first');
            labyrinthClearRate._beaconPlanCells = { fills: [], centers: [{ idx: 1, later: true, watch: [] }] };
            expect(label()).not.toContain('Press Beacons first');
            labyrinthClearRate.clearBeaconOverlays();
            expect(label()).toContain('Press Beacons first');
        });

        test('one place stores the shroud plan; a revealed guess joins or leaves it', () => {
            labyrinthClearRate.currentFloor = 4;
            labyrinthClearRate.storeShroudStepPlan(8, [10, 20]);
            expect(labyrinthClearRate._shroudStepPlan).toMatchObject({ cols: 8, floor: 4 });
            expect(labyrinthClearRate._shroudStepPlan.targets.map((x) => x.idx)).toEqual([10, 20]);
            labyrinthClearRate.amendShroudStepPlan(30, true);
            labyrinthClearRate.amendShroudStepPlan(10, false);
            labyrinthClearRate.amendShroudStepPlan(20, true);
            expect(labyrinthClearRate._shroudStepPlan.targets.map((x) => x.idx)).toEqual([20, 30]);
            labyrinthClearRate.clearPathOverlays();
            expect(labyrinthClearRate._shroudStepPlan).toBeNull();
        });

        test('setting off drops both plans', () => {
            flip(true);
            labyrinthClearRate.injectTileControls();
            labyrinthClearRate._shroudStepPlan = { floor: 1, targets: [] };
            labyrinthClearRate._beaconStepPlan = { floor: 1, targets: [] };
            flip(false);
            expect(labyrinthClearRate._shroudStepPlan).toBeNull();
            expect(labyrinthClearRate._beaconStepPlan).toBeNull();
        });

        test('a room that turns out to need a shroud joins the plan in route order', () => {
            labyrinthClearRate.currentFloor = 4;
            labyrinthClearRate.storeShroudStepPlan(8, [10, 30], [10, 20, 30, 40]);
            labyrinthClearRate.amendShroudStepPlan(20, true);
            labyrinthClearRate.amendShroudStepPlan(40, true);
            expect(labyrinthClearRate._shroudStepPlan.targets.map((x) => x.idx)).toEqual([10, 20, 30, 40]);
            // The Route step reads the whole route, in the same walking order
            expect(labyrinthClearRate._shroudStepPlan.route).toEqual([10, 20, 30, 40]);
        });

        test('the Route step queues the exit where the walking order puts it, before a chest branch', () => {
            labyrinthClearRate.currentFloor = 4;
            // Standing beside the exit (15) with a chest branch (3, 2) farther away: walking order has the exit
            // first, and clearing it no longer leaves the floor, so it is queued first
            labyrinthClearRate.storeShroudStepPlan(4, [], [15, 3, 2], 15);
            expect(labyrinthClearRate._shroudStepPlan.route).toEqual([15, 3, 2]);
            // The shroud order map is the walking order, untouched
            expect([...labyrinthClearRate._shroudStepPlan.order.keys()]).toEqual([15, 3, 2]);
            // An exit that is not on the route is not added to it
            labyrinthClearRate.storeShroudStepPlan(4, [], [3, 2], 15);
            expect(labyrinthClearRate._shroudStepPlan.route).toEqual([3, 2]);
        });

        describe('a beacon is offered for the shroud room the route is waiting on', () => {
            const SIDE = 4; // floor 1
            const shown = (over = {}) => ({ roomType: '/labyrinth_room_types/combat', ...over });
            let lab;
            /** The game's panel, reachable the way the stepper reaches it: a class instance in the fiber tree */
            const mountPanel = () => {
                let rootEl = document.getElementById('root');
                if (!rootEl) {
                    rootEl = document.createElement('div');
                    rootEl.id = 'root';
                    document.body.appendChild(rootEl);
                }
                const panel = { handleRoomClick() {}, state: { supplyMode: null }, props: { characterLabyrinth: lab } };
                rootEl._reactRootContainer = {
                    current: {
                        stateNode: null,
                        sibling: null,
                        child: { stateNode: panel, child: null, sibling: null },
                    },
                };
            };
            const plan = () => labyrinthClearRate.currentBeaconStepPlan();

            beforeEach(async () => {
                (await import('./labyrinth-path-stepper.js')).resetPanelCache();
                flip(true);
                // Entrance, a cleared room, then a hidden room the planner counted as a shroud, then the rest
                lab = {
                    currentFloor: 1,
                    beaconCount: 3,
                    shroudCount: 2,
                    pathData: '[]',
                    roomData: [
                        [shown({ isCleared: true }), shown({ isCleared: true }), null, null],
                        [shown(), shown(), null, null],
                        [shown(), shown(), shown(), shown()],
                        [shown(), shown(), shown(), shown()],
                    ],
                };
                mountPanel();
                labyrinthClearRate.currentFloor = 1;
                labyrinthClearRate._beaconPlanCells = null;
                labyrinthClearRate._beaconStepPlan = null;
                labyrinthClearRate._revealBeaconPlan = null;
                // Route 1 → 2 → 3; room 2 costs a shroud
                labyrinthClearRate.storeShroudStepPlan(SIDE, [2], [1, 2, 3]);
            });
            afterEach(() => {
                document.getElementById('root')?.remove();
                labyrinthClearRate._beaconPlanCells = null;
                labyrinthClearRate._revealBeaconPlan = null;
            });

            test('the beacon goes where it reveals the most, the route’s other hidden shroud rooms counting double', () => {
                // A hidden row of shroud rooms, like a fresh floor: 2 and 3 are both planned shrouds, and the
                // row below is hidden too. A beacon on 3 or 7 reveals as many rooms as one on 2, but the tie
                // goes to the nearest; make room 6's side richer and the beacon moves there.
                lab.roomData[2] = [shown(), shown(), null, null];
                lab.roomData[3] = [shown(), shown(), null, shown()];
                labyrinthClearRate.storeShroudStepPlan(SIDE, [2, 3], [1, 2, 3]);
                const target = plan().targets[0];
                // Hidden: 2, 3, 6, 7, 10, 11, 14. From 6: 2, 6, 7, 10, 3(2), 11(2), 14(2) = all seven
                expect(target.idx).toBe(6);
                expect(target.forShroud).toBe(2);
                expect(target.watch.sort((a, b) => a - b)).toEqual([2, 3, 6, 7, 10, 11, 14]);
            });

            test('the hidden exit earns a beacon nothing and is not one of the rooms it waits for', () => {
                // Hidden: 9, which the route waits on, and the exit, 15. A beacon on 10 would light both
                lab.roomData[0] = lab.roomData[0].map(() => shown({ isCleared: true }));
                lab.roomData[1] = lab.roomData[1].map(() => shown({ isCleared: true }));
                lab.roomData[2] = [shown(), null, shown(), shown()];
                lab.roomData[3] = [shown(), shown(), shown(), null];
                labyrinthClearRate.storeShroudStepPlan(SIDE, [9], [9, 10, 11, 15], 15);
                expect(plan().targets).toEqual([expect.objectContaining({ idx: 9, forShroud: 9, watch: [9] })]);
            });

            test('with no drawn beacon plan, one beacon on the hidden room itself, the same plan every time', () => {
                expect(labyrinthClearRate.shroudRevealNeed()).toBe(2);
                const first = plan();
                expect(first.targets).toHaveLength(1);
                expect(first.targets[0]).toMatchObject({ idx: 2, forShroud: 2, later: false });
                // What it will reveal: the hidden rooms within two steps of room 2, itself included
                expect(first.targets[0].watch.sort((a, b) => a - b)).toEqual([2, 3, 6, 7]);
                // The stepper compares plans by identity between its two presses
                expect(plan()).toBe(first);
            });

            test('a beacon drawn for later that reveals the room is brought forward, once', () => {
                labyrinthClearRate._beaconPlanCells = {
                    fills: [],
                    centers: [
                        { idx: 12, label: 'B1', watch: [13] },
                        { idx: 6, label: 'B2', later: true, watch: [2, 3, 7] },
                        { idx: 15, label: 'B3', later: true, watch: [11] },
                    ],
                };
                const drawn = plan();
                // Ahead of the unrelated B1: the step takes the first target, and the route is waiting on this one
                expect(drawn.targets.map((c) => c.label)).toEqual(['B2', 'B1']);
                expect(drawn.targets[0]).toMatchObject({ idx: 6, forShroud: 2, later: false });
                expect(drawn.later.map((c) => c.label)).toEqual(['B3']);
                // Asked again, it is not added twice
                expect(plan().targets.map((c) => c.label)).toEqual(['B2', 'B1']);
                expect(labyrinthClearRate._revealBeaconPlan).toBeNull();
            });

            test('a beacon already due now that reveals the room goes first and says what it is for', () => {
                labyrinthClearRate._beaconPlanCells = {
                    fills: [],
                    centers: [
                        { idx: 12, label: 'B1', watch: [13] },
                        { idx: 6, label: 'B2', watch: [2, 3] },
                        { idx: 15, label: 'B3', later: true, watch: [2] },
                    ],
                };
                const drawn = plan();
                expect(drawn.targets.map((c) => c.label)).toEqual(['B2', 'B1']);
                expect(drawn.targets[0]).toMatchObject({ idx: 6, forShroud: 2 });
                expect(drawn.targets[1].forShroud).toBeUndefined();
                // The later one that also covers it stays later: one beacon is enough
                expect(drawn.later.map((c) => c.label)).toEqual(['B3']);
                // The need gone, the drawn order and the plain beacons are back
                lab.roomData[0][2] = shown();
                const back = plan();
                expect(back.targets.map((c) => c.label)).toEqual(['B1', 'B2']);
                expect(back.targets.some((c) => Number.isInteger(c.forShroud))).toBe(false);
            });

            test('the Next step is the drawn beacon that reveals the room, not "blocked"', () => {
                // The planner's own copy of the grid gives the drawn plan its width, as on a live floor
                const before = labyrinthClearRate.roomData;
                labyrinthClearRate.roomData = lab.roomData;
                onTestFinished(() => {
                    labyrinthClearRate.roomData = before;
                });
                labyrinthClearRate._beaconPlanCells = {
                    fills: [],
                    centers: [
                        { idx: 12, label: 'B1', watch: [13] },
                        { idx: 6, label: 'B2', watch: [2, 3] },
                    ],
                };
                const next = labyrinthClearRate.describeNextStep();
                expect(next).toMatchObject({ kind: 'beacon', action: 'use', idx: 6, forShroud: 2 });
                expect(next.label).toBe('Next ▸ beacon 3,2');
                expect(next.reason).toContain('it reveals room 3,1');
            });

            test('a later beacon already pressed is not brought forward again: the room gets its own', () => {
                labyrinthClearRate._beaconPlanCells = {
                    fills: [],
                    centers: [{ idx: 6, label: 'B1', later: true, watch: [2] }],
                };
                labyrinthClearRate.drawnBeaconStepPlan().placed.add(6);
                const p = plan();
                expect(p.targets).toHaveLength(1);
                expect(p.targets[0]).toMatchObject({ idx: 2, forShroud: 2 });
            });

            test('nothing is offered when the route is not waiting on a hidden shroud room', () => {
                // The room is revealed: the Shroud step can act on it
                lab.roomData[0][2] = shown();
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
                expect(plan()).toBeNull();
                // Hidden again but an ordinary room comes first
                lab.roomData[0][2] = null;
                lab.roomData[0][1] = shown();
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
                // The hidden room is already in the game's path
                lab.roomData[0][1] = shown({ isCleared: true });
                lab.pathData = '[{"x":2,"y":0}]';
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
                // Shrouded (cleared) since
                lab.pathData = '[]';
                lab.roomData[0][2] = shown({ isCleared: true });
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
            });

            test('another floor, an unreadable path, or no route gives nothing', () => {
                lab.pathData = '{broken';
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
                lab.pathData = '[]';
                lab.currentFloor = 2;
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
                lab.currentFloor = 1;
                labyrinthClearRate._shroudStepPlan = null;
                expect(labyrinthClearRate.shroudRevealNeed()).toBeNull();
            });

            test('the Beacon button names the room and says what it reveals; the need gone, it goes back', () => {
                labyrinthClearRate.injectTileControls();
                labyrinthClearRate.storeShroudStepPlan(SIDE, [2], [1, 2, 3]);
                const beacon = () => document.querySelector('.mwi-labyrinth-step-beacon');
                expect(beacon().textContent).toBe('Use beacon ▸ 3,1');
                expect(beacon().title).toContain('it reveals room 3,1, which the route needs a shroud for');
                // Next lights the way to the exit first: with no Beacons plan drawn it offers to work one out
                expect(document.querySelector('.mwi-labyrinth-step-next').textContent).toBe('Next ▸ beacons');
                expect(document.querySelector('.mwi-labyrinth-step-next').dataset.stepKind).toBe('plan-beacons');
                // Once that was tried on this floor, Next offers the beacon for the hidden shroud room
                labyrinthClearRate._exitBeaconsTried = {
                    floor: labyrinthClearRate.currentFloor,
                    characterId: labyrinthClearRate._shroudStepPlan.characterId,
                    run: lab.startedAt ?? null,
                };
                labyrinthClearRate.refreshStepButtons();
                expect(document.querySelector('.mwi-labyrinth-step-next').textContent).toBe('Next ▸ beacon 3,1');
                expect(document.querySelector('.mwi-labyrinth-step-next').dataset.stepKind).toBe('beacon');
                labyrinthClearRate._exitBeaconsTried = null;
                lab.roomData[0][2] = shown();
                labyrinthClearRate.refreshStepButtons();
                expect(beacon().title).toContain('Press Beacons first');
                expect(labyrinthClearRate._revealBeaconPlan).toBeNull();
            });

            test('turning the setting off drops the reveal plan', () => {
                plan();
                expect(labyrinthClearRate._revealBeaconPlan).not.toBeNull();
                flip(false);
                expect(labyrinthClearRate._revealBeaconPlan).toBeNull();
            });
        });

        describe('the room the next step acts on is lit', () => {
            const lights = () => [...document.querySelectorAll('.mwi-labyrinth-step-target')];
            const cellAt = (x, y) => {
                const cell = document.createElement('div');
                cell.className = 'LabyrinthPanel_roomCell_abc';
                cell.dataset.roomX = String(x);
                cell.dataset.roomY = String(y);
                document.body.appendChild(cell);
                return cell;
            };
            let steps;
            const fakeStepper = () => {
                labyrinthClearRate._stepper?.dispose();
                labyrinthClearRate._stepper = {
                    describe: (kind) => steps[kind],
                    isBusy: () => false,
                    dispose: () => {},
                    press: async () => {},
                };
            };
            const none = { action: 'none', code: 'no-plan', label: 'x', reason: 'x' };
            // The route waiting on a shroud: Next then acts on the Shroud step
            const waits = { action: 'none', code: 'shroud-first', label: 'Route ▸ blocked', reason: 'w' };
            let gamePanel;
            /** Mount the game's panel with a supply armed (or none), the way the stepper reaches it */
            const setArmed = (mode) => {
                const rootEl =
                    document.getElementById('root') ||
                    document.body.appendChild(Object.assign(document.createElement('div'), { id: 'root' }));
                gamePanel = { handleRoomClick() {}, state: { supplyMode: mode }, props: {} };
                rootEl._reactRootContainer = {
                    current: {
                        stateNode: null,
                        sibling: null,
                        child: { stateNode: gamePanel, child: null, sibling: null },
                    },
                };
                resetPanelCacheFn();
            };
            let resetPanelCacheFn = () => {};
            const btn = (kind) => document.querySelector(`.mwi-labyrinth-step-${kind}`);
            const fire = (el, type) => el.dispatchEvent(new Event(type));

            beforeEach(async () => {
                resetPanelCacheFn = (await import('./labyrinth-path-stepper.js')).resetPanelCache;
                resetPanelCacheFn();
                flip(true);
                labyrinthClearRate.injectTileControls();
                steps = { shroud: none, beacon: none, route: none };
                fakeStepper();
            });
            afterEach(() => {
                const rootEl = document.getElementById('root');
                if (rootEl) delete rootEl._reactRootContainer;
                resetPanelCacheFn();
            });

            test('pointing at Next lights the shroud room it would arm and leaving takes the light off', () => {
                const cell = cellAt(7, 6);
                steps.route = waits;
                steps.shroud = { action: 'use', code: 'ready', idx: 55, x: 7, y: 6, label: 'l', reason: 'r' };
                fire(btn('next'), 'mouseenter');
                expect(lights()).toHaveLength(1);
                expect(lights()[0].parentElement).toBe(cell);
                expect(lights()[0].dataset.stepKind).toBe('shroud');
                expect(lights()[0].style.pointerEvents).toBe('none');
                fire(btn('next'), 'mouseleave');
                expect(lights()).toHaveLength(0);
            });

            test('pointing at Next lights the route room, also when the step is held up at that room', () => {
                const cell = cellAt(4, 2);
                steps.route = { action: 'path', code: 'ready', idx: 20, x: 4, y: 2, label: 'l', reason: 'r' };
                fire(btn('next'), 'mouseenter');
                expect(lights()).toHaveLength(1);
                expect(lights()[0].parentElement).toBe(cell);
                expect(lights()[0].dataset.stepKind).toBe('route');
                // Waiting on a shroud there with none to place: still shown, so the player sees which room
                steps.route = { ...waits, idx: 20, x: 4, y: 2 };
                steps.shroud = { ...none, reason: 'no shrouds' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(1);
                expect(lights()[0].dataset.stepKind).toBe('route');
                // The game refusing the room is held at that room as well
                steps.route = { action: 'none', code: 'not-pathable', idx: 20, x: 4, y: 2, label: 'l', reason: 'r' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(1);
                // Nothing left: no room, no light
                steps.route = none;
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(0);
                fire(btn('next'), 'mouseleave');
            });

            test('a labyrinth_updated redraws the buttons again once the game has re-rendered', () => {
                vi.useFakeTimers();
                try {
                    steps.route = {
                        action: 'path',
                        code: 'ready',
                        idx: 1,
                        x: 1,
                        y: 0,
                        label: 'Route ▸ 2,1',
                        reason: 'r',
                    };
                    labyrinthClearRate.refreshStepButtons();
                    expect(btn('next').textContent).toBe('Next ▸ queue 2,1');
                    // A room queued by hand: the panel's props only change after the message handler returns
                    labyrinthClearRate.refreshStepButtonsSoon();
                    steps.route = { ...steps.route, idx: 2, x: 2, label: 'Route ▸ 3,1' };
                    expect(btn('next').textContent).toBe('Next ▸ queue 2,1');
                    vi.advanceTimersByTime(250);
                    expect(btn('next').textContent).toBe('Next ▸ queue 3,1');
                    // Disposing drops a pending redraw
                    labyrinthClearRate.refreshStepButtonsSoon();
                    labyrinthClearRate.disposeStepper();
                    expect(labyrinthClearRate._stepRefreshTimer).toBeNull();
                } finally {
                    vi.useRealTimers();
                }
            });

            test('a route step is never "armed": with nothing pointed at it lights nothing', () => {
                cellAt(4, 2);
                steps.route = { action: 'path', code: 'ready', idx: 20, x: 4, y: 2, label: 'l', reason: 'r' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(0);
                expect(labyrinthClearRate._stepArmedTimer).toBeFalsy();
            });

            test('pointing at Beacon lights the beacon room, and keyboard focus counts as pointing', () => {
                cellAt(7, 6);
                const beaconCell = cellAt(2, 3);
                steps.shroud = { action: 'use', code: 'ready', idx: 55, x: 7, y: 6, label: 'l', reason: 'r' };
                steps.beacon = { action: 'use', code: 'ready', idx: 26, x: 2, y: 3, label: 'l', reason: 'r' };
                steps.route = waits;
                fire(btn('beacon'), 'focus');
                expect(lights()).toHaveLength(1);
                expect(lights()[0].parentElement).toBe(beaconCell);
                expect(lights()[0].dataset.stepKind).toBe('beacon');
                fire(btn('beacon'), 'blur');
                expect(lights()).toHaveLength(0);
            });

            test('an armed supply lights its room with nothing pointed at (a phone never hovers)', () => {
                const cell = cellAt(7, 6);
                steps.route = waits;
                steps.shroud = { action: 'use', code: 'ready', idx: 55, x: 7, y: 6, label: 'l', reason: 'r' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(0);
                setArmed('shroud');
                steps.shroud = { ...steps.shroud, action: 'room' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(1);
                expect(lights()[0].parentElement).toBe(cell);
            });

            test('the game disarming on its own takes the armed light and the "room" label off', () => {
                vi.useFakeTimers();
                try {
                    cellAt(7, 6);
                    steps.route = waits;
                    setArmed('shroud');
                    steps.shroud = { action: 'room', code: 'ready', idx: 55, x: 7, y: 6, label: 'room', reason: 'r' };
                    labyrinthClearRate.refreshStepButtons();
                    labyrinthClearRate.setTileStatus('Shroud ready: press again for room 8,7');
                    expect(lights()).toHaveLength(1);
                    expect(labyrinthClearRate._stepArmedTimer).toBeTruthy();
                    // The game's own X: client state only, no message
                    gamePanel.state.supplyMode = null;
                    steps.shroud = { ...steps.shroud, action: 'use', label: 'use' };
                    vi.advanceTimersByTime(350);
                    expect(lights()).toHaveLength(0);
                    expect(btn('next').textContent).toBe('Next ▸ shroud 8,7');
                    // The "ready" line went with it
                    expect(q('status').textContent).toBe('');
                    // And the watch stops with nothing armed
                    expect(labyrinthClearRate._stepArmedTimer).toBeNull();
                } finally {
                    vi.useRealTimers();
                }
            });

            test('the armed watch stops when the stepper is disposed or the setting goes off', () => {
                cellAt(7, 6);
                steps.route = waits;
                setArmed('shroud');
                steps.shroud = { action: 'room', code: 'ready', idx: 55, x: 7, y: 6, label: 'room', reason: 'r' };
                labyrinthClearRate.refreshStepButtons();
                expect(labyrinthClearRate._stepArmedTimer).toBeTruthy();
                flip(false);
                expect(labyrinthClearRate._stepArmedTimer).toBeNull();
                flip(true);
                fakeStepper();
                labyrinthClearRate.refreshStepButtons();
                expect(labyrinthClearRate._stepArmedTimer).toBeTruthy();
                labyrinthClearRate.disposeStepper();
                expect(labyrinthClearRate._stepArmedTimer).toBeNull();
            });

            test('the light follows the step to the next room and is not redrawn while it stays', () => {
                const first = cellAt(1, 1);
                const second = cellAt(2, 1);
                steps.route = waits;
                steps.shroud = { action: 'use', code: 'ready', idx: 9, x: 1, y: 1, label: 'l', reason: 'r' };
                fire(btn('next'), 'mouseenter');
                const light = lights()[0];
                expect(light.parentElement).toBe(first);
                labyrinthClearRate.refreshStepButtons();
                expect(lights()[0]).toBe(light);
                steps.shroud = { ...steps.shroud, idx: 10, x: 2 };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(1);
                expect(lights()[0].parentElement).toBe(second);
            });

            test('nothing to do, or a room not on screen, lights nothing', () => {
                fire(btn('next'), 'mouseenter');
                expect(lights()).toHaveLength(0);
                steps.route = waits;
                steps.shroud = { action: 'use', code: 'ready', idx: 9, x: 5, y: 5, label: 'l', reason: 'r' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(0);
            });

            test('a plan that ends while pointed at takes the light off', () => {
                cellAt(1, 1);
                steps.route = waits;
                steps.shroud = { action: 'room', code: 'ready', idx: 9, x: 1, y: 1, label: 'l', reason: 'r' };
                fire(btn('next'), 'mouseenter');
                expect(lights()).toHaveLength(1);
                steps.shroud = none;
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(0);
            });

            test('a button removed without a mouseleave stops counting as pointed at', () => {
                cellAt(1, 1);
                steps.route = waits;
                steps.shroud = { action: 'use', code: 'ready', idx: 9, x: 1, y: 1, label: 'l', reason: 'r' };
                fire(btn('next'), 'mouseenter');
                expect(lights()).toHaveLength(1);
                btn('next').remove();
                labyrinthClearRate.syncStepButtons();
                fakeStepper();
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(0);
            });

            test('turning the setting off, or disposing, takes the light off', () => {
                cellAt(1, 1);
                steps.route = waits;
                setArmed('shroud');
                steps.shroud = { action: 'room', code: 'ready', idx: 9, x: 1, y: 1, label: 'l', reason: 'r' };
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(1);
                flip(false);
                expect(lights()).toHaveLength(0);
                flip(true);
                fakeStepper();
                labyrinthClearRate.refreshStepButtons();
                expect(lights()).toHaveLength(1);
                labyrinthClearRate.disposeStepper();
                expect(lights()).toHaveLength(0);
            });

            describe('the Next button picks one step', () => {
                const at = (over) => ({
                    action: 'use',
                    code: 'ready',
                    idx: 5,
                    x: 2,
                    y: 3,
                    label: 'l',
                    reason: 'why',
                    ...over,
                });
                const next = () => labyrinthClearRate.describeNextStep();

                test('a route room is queued', () => {
                    steps.route = at({ action: 'path' });
                    expect(next()).toMatchObject({ kind: 'route', action: 'path', label: 'Next ▸ queue 3,4' });
                });

                test('a shroud room waiting on a shroud: arm it, then pick the room once armed', () => {
                    steps.route = waits;
                    steps.shroud = at();
                    expect(next()).toMatchObject({ kind: 'shroud', label: 'Next ▸ shroud 3,4' });
                    setArmed('shroud');
                    // While a supply is armed the route names its next room with code 'armed'
                    steps.route = { action: 'none', code: 'armed', label: 'Route ▸ blocked', reason: 'a', idx: 5 };
                    steps.shroud = at({ action: 'room' });
                    expect(next()).toMatchObject({
                        kind: 'shroud',
                        action: 'room',
                        label: 'Next ▸ pick 3,4',
                        pressOptions: { onlyIdx: 5 },
                    });
                });

                describe('a shroud already armed is picked only for the route room (#1278)', () => {
                    const armedRoute = (idx, x, y) => ({
                        action: 'none',
                        code: 'armed',
                        label: 'Route ▸ blocked',
                        reason: 'Use or cancel the armed shroud first',
                        idx,
                        x,
                        y,
                    });
                    /** Unrestricted, the stepper offers the earlier planned room 2,2 (idx 9); restricted, `restricted` */
                    const stepperWith = (routeStep, restricted) => {
                        const asked = [];
                        labyrinthClearRate._stepper.describe = (kind, options) => {
                            if (kind === 'route') return routeStep;
                            if (kind === 'beacon') return none;
                            asked.push(options);
                            if (options?.onlyIdx === undefined) return at({ action: 'room', idx: 9, x: 1, y: 1 });
                            return restricted;
                        };
                        return asked;
                    };

                    test('an earlier planned room is never picked ahead of the route room', () => {
                        setArmed('shroud');
                        const asked = stepperWith(armedRoute(59, 3, 7), at({ action: 'room', idx: 59, x: 3, y: 7 }));
                        expect(next()).toMatchObject({
                            kind: 'shroud',
                            action: 'room',
                            idx: 59,
                            label: 'Next ▸ pick 4,8',
                            pressOptions: { onlyIdx: 59 },
                        });
                        expect(asked).toEqual([{ onlyIdx: 59 }]);
                    });

                    test('the route room cannot take it (hidden, or not a shroud room): use or cancel it', () => {
                        setArmed('shroud');
                        const noShroud = { ...none, code: 'invalid', reason: 'not revealed' };
                        stepperWith(armedRoute(59, 3, 7), noShroud);
                        expect(next()).toMatchObject({
                            kind: null,
                            action: 'none',
                            code: 'armed',
                            label: 'Next ▸ blocked',
                            reason: 'Use or cancel the armed shroud first',
                        });
                    });

                    test.each([
                        ['done', 'Route done'],
                        ['queued', 'Route queued'],
                        ['no-plan', 'Next ▸'],
                    ])('route %s (no route room): no pick, the route keeps its own label', (code, label) => {
                        setArmed('shroud');
                        const asked = stepperWith({ action: 'none', code, label, reason: 'r' }, none);
                        const d = next();
                        expect(d).toMatchObject({ action: 'none', kind: null });
                        expect(d.label).toBe(label);
                        expect(asked).toEqual([]);
                    });

                    test("a press of Next's armed pick re-checks the same restricted step", () => {
                        const press = vi.fn(async () => {});
                        labyrinthClearRate._stepper.press = press;
                        setArmed('shroud');
                        stepperWith(armedRoute(59, 3, 7), at({ action: 'room', idx: 59, x: 3, y: 7 }));
                        btn('next').click();
                        expect(press).toHaveBeenCalledTimes(1);
                        expect(press).toHaveBeenLastCalledWith('shroud', { onlyIdx: 59 });
                    });

                    test('an armed shroud with no step picking it is still watched for the game disarming it', () => {
                        setArmed('shroud');
                        // Armed with the Shroud button for a room no step picks
                        steps.route = armedRoute(59, 3, 7);
                        const watch = vi.spyOn(labyrinthClearRate, 'watchArmedStep');
                        labyrinthClearRate.refreshStepButtons();
                        expect(watch).toHaveBeenLastCalledWith('shroud');
                        setArmed(null);
                        steps.route = none;
                        labyrinthClearRate.refreshStepButtons();
                        expect(watch).toHaveBeenLastCalledWith(null);
                        watch.mockRestore();
                    });
                });

                test('a hidden shroud room: arm a beacon for it, then pick the room once armed', () => {
                    steps.route = waits;
                    steps.shroud = { ...none, reason: 'room not revealed' };
                    steps.beacon = at({ forShroud: 7, x: 1, y: 1 });
                    expect(next()).toMatchObject({ kind: 'beacon', label: 'Next ▸ beacon 2,2' });
                    setArmed('beacon');
                    steps.beacon = at({ action: 'room', forShroud: 7, x: 1, y: 1 });
                    expect(next()).toMatchObject({ kind: 'beacon', action: 'room', label: 'Next ▸ pick 2,2' });
                });

                test("a supply armed by the Beacon step's own plan: Next shows that pick, ahead of the route", () => {
                    steps.route = at({ action: 'path' });
                    setArmed('beacon');
                    steps.beacon = at({ action: 'room', x: 6, y: 5 });
                    expect(next()).toMatchObject({ kind: 'beacon', label: 'Next ▸ pick 7,6' });
                });

                test('a mode the stepper no longer sees as armed does not hold the route back', () => {
                    steps.route = at({ action: 'path' });
                    setArmed('shroud');
                    steps.shroud = at();
                    expect(next()).toMatchObject({ kind: 'route', label: 'Next ▸ queue 3,4' });
                });

                test('the route waits on a hidden shroud room: Next waits for it, never shrouds a room beyond it', () => {
                    // Floor 12 as reported: route room 4,8 (idx 59) hidden, planned shroud room 5,8 (idx 60) revealed
                    setArmed(null);
                    const roomData = Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => ({})));
                    roomData[7][3] = null;
                    gamePanel.props = { characterLabyrinth: { roomData, currentFloor: 12 } };
                    steps.route = { ...waits, idx: 59, x: 3, y: 7 };
                    const asked = [];
                    labyrinthClearRate._stepper.describe = (kind, options) => {
                        if (kind === 'route') return steps.route;
                        if (kind === 'beacon') return none;
                        asked.push(options);
                        // Unrestricted, the stepper would offer the revealed room beyond
                        return options?.onlyIdx === 59 ? none : at({ idx: 60, x: 4, y: 7 });
                    };
                    expect(next()).toMatchObject({ kind: null, code: 'wait-reveal', label: 'Next ▸ wait for 4,8' });
                    expect(asked).toEqual([{ onlyIdx: 59 }]);
                    // Once 4,8 is revealed, Next shrouds it
                    roomData[7][3] = {};
                    labyrinthClearRate._stepper.describe = (kind, options) =>
                        kind === 'route' ? steps.route : options?.onlyIdx === 59 ? at({ idx: 59, x: 3, y: 7 }) : none;
                    expect(next()).toMatchObject({
                        kind: 'shroud',
                        label: 'Next ▸ shroud 4,8',
                        pressOptions: { onlyIdx: 59 },
                    });
                });

                test("a shroud needed, none held and no beacon applies: blocked, with the shroud step's reason", () => {
                    steps.route = { ...waits, idx: 9, x: 4, y: 4 };
                    steps.shroud = { ...none, code: 'none-held', reason: 'You have no shrouds' };
                    // A beacon that is not for the shroud room does not count
                    steps.beacon = at();
                    const d = next();
                    expect(d).toMatchObject({
                        kind: null,
                        action: 'none',
                        label: 'Next ▸ blocked',
                        reason: 'You have no shrouds',
                        x: 4,
                        y: 4,
                    });
                });

                test.each([
                    [
                        'no plan',
                        { action: 'none', code: 'no-plan', label: 'Route ▸', reason: 'Press Path first' },
                        'Next ▸',
                    ],
                    ['no map', { action: 'none', code: 'no-map', label: 'Route ▸', reason: 'no map' }, 'Next ▸'],
                    ['stale', { action: 'none', code: 'stale', label: 'Route ▸', reason: 'stale' }, 'Next ▸'],
                    ['route done', { action: 'none', code: 'done', label: 'Route done', reason: 'done' }, 'Route done'],
                    [
                        'route queued',
                        { action: 'none', code: 'queued', label: 'Route queued', reason: 'q' },
                        'Route queued',
                    ],
                    [
                        'path full',
                        { action: 'none', code: 'cap', label: 'Max Path full', reason: 'cap' },
                        'Max Path full',
                    ],
                    [
                        'no rooms',
                        { action: 'none', code: 'nothing-needed', label: 'No route rooms', reason: 'n' },
                        'No route rooms',
                    ],
                    [
                        'the game refuses the room',
                        {
                            action: 'none',
                            code: 'not-pathable',
                            label: 'Route ▸ blocked',
                            reason: 'refused',
                            x: 1,
                            y: 1,
                        },
                        'Next ▸ blocked',
                    ],
                ])('%s passes through with its own hover', (_name, step, label) => {
                    steps.route = step;
                    const d = next();
                    expect(d.kind).toBeNull();
                    expect(d.action).toBe('none');
                    expect(d.label).toBe(label);
                    expect(d.reason).toBe(step.reason);
                });

                test("one click presses once with the step's kind; the Beacon button presses the beacon step", async () => {
                    const press = vi.fn(async () => {});
                    labyrinthClearRate._stepper.press = press;
                    steps.route = at({ action: 'path' });
                    btn('next').click();
                    expect(press).toHaveBeenCalledTimes(1);
                    expect(press).toHaveBeenLastCalledWith('route');
                    steps.route = { ...waits, idx: 5 };
                    steps.shroud = at();
                    btn('next').click();
                    expect(press).toHaveBeenCalledTimes(2);
                    // Only the route's own room: the press re-checks the same restricted step
                    expect(press).toHaveBeenLastCalledWith('shroud', { onlyIdx: 5 });
                    steps.shroud = none;
                    steps.beacon = at({ forShroud: 3 });
                    btn('next').click();
                    expect(press).toHaveBeenLastCalledWith('beacon');
                    btn('beacon').click();
                    expect(press).toHaveBeenCalledTimes(4);
                    expect(press).toHaveBeenLastCalledWith('beacon');
                });

                test('a click on a step with nothing to press calls nothing and says why', () => {
                    const press = vi.fn(async () => {});
                    labyrinthClearRate._stepper.press = press;
                    const status = vi.spyOn(labyrinthClearRate, 'setTileStatus');
                    steps.route = { action: 'none', code: 'done', label: 'Route done', reason: 'Route is done' };
                    btn('next').click();
                    expect(status).toHaveBeenLastCalledWith('Route is done', false);
                    steps.route = { action: 'none', code: 'cap', label: 'Max Path full', reason: 'Path is full' };
                    btn('next').click();
                    expect(status).toHaveBeenLastCalledWith('Path is full', true);
                    steps.route = waits;
                    steps.shroud = { ...none, reason: 'No shrouds' };
                    btn('next').click();
                    expect(status).toHaveBeenLastCalledWith('No shrouds', true);
                    expect(press).not.toHaveBeenCalled();
                    status.mockRestore();
                });

                test('the button takes its color from the step and dims when nothing can be pressed', () => {
                    const color = () => btn('next').style.background;
                    steps.route = at({ action: 'path' });
                    labyrinthClearRate.refreshStepButtons();
                    expect(color()).toBe('#2e8b57');
                    expect(btn('next').style.opacity).toBe('1');
                    steps.route = waits;
                    steps.shroud = at();
                    labyrinthClearRate.refreshStepButtons();
                    expect(color()).toBe('#c0392b');
                    steps.shroud = none;
                    steps.beacon = at({ forShroud: 3 });
                    labyrinthClearRate.refreshStepButtons();
                    expect(color()).toBe('#16806a');
                    steps.beacon = none;
                    labyrinthClearRate.refreshStepButtons();
                    expect(color()).toBe('#2e8b57');
                    expect(btn('next').style.opacity).toBe('0.6');
                    expect(btn('next').title).toBe('x');
                });

                test('pointing at Next lights the beacon room it would arm, in the beacon color', () => {
                    const cell = cellAt(1, 1);
                    steps.route = waits;
                    steps.beacon = at({ forShroud: 3, x: 1, y: 1 });
                    fire(btn('next'), 'mouseenter');
                    expect(lights()[0].parentElement).toBe(cell);
                    expect(lights()[0].dataset.stepKind).toBe('beacon');
                });
            });
        });

        test('a new Path press (overlays cleared) withdraws the old shroud plan', () => {
            labyrinthClearRate._shroudStepPlan = { floor: 1, targets: [{ idx: 1 }] };
            labyrinthClearRate.clearPathOverlays();
            expect(labyrinthClearRate._shroudStepPlan).toBeNull();
        });
    });

    describe('the Size stepper follows its setting without waiting for the toolbar to be rebuilt', () => {
        const watcher = () => settingWatchers.find((w) => w.key === 'labyrinthGridScaleControl');
        const flip = (on) => {
            configMock.getSetting.mockImplementation(
                (key) => key === 'labyrinthRoomDistribution' || (key === 'labyrinthGridScaleControl' && on)
            );
            watcher().cb(on);
        };

        beforeEach(() => {
            settingWatchers.length = 0;
            labyrinthClearRate.watchHalfSettings();
        });

        afterEach(() => {
            labyrinthClearRate._settingUnsubs?.forEach((unsub) => unsub());
            labyrinthClearRate._settingUnsubs = null;
        });

        test('switched back on, the stepper appears in the open toolbar ahead of the auto-calc toggle', () => {
            flip(false);
            labyrinthClearRate.injectTileControls();
            expect(panel().querySelector('.mwi-labyrinth-grid-scale')).toBeNull();

            flip(true);

            const size = panel().querySelector('.mwi-labyrinth-grid-scale');
            expect(size).not.toBeNull();
            expect(before(size, q('auto-toggle'))).toBe(true);
            expect(panel().lastElementChild.textContent).toBe('Spread');
            // Working, not just drawn: it moves the grid size setting
            size.querySelector('[data-role="larger"]').click();
            expect(settings.map.get('labyrinthGridScale')).toBe(1.25);
        });

        test('switched back on again and again it is drawn once; switched off it goes', () => {
            flip(false);
            labyrinthClearRate.injectTileControls();

            flip(true);
            flip(true);
            expect(panel().querySelectorAll('.mwi-labyrinth-grid-scale')).toHaveLength(1);

            flip(false);
            expect(panel().querySelector('.mwi-labyrinth-grid-scale')).toBeNull();
        });

        test('with no toolbar on the page a change draws nothing and throws nothing', () => {
            document.body.innerHTML = '';
            expect(() => flip(true)).not.toThrow();
            expect(document.querySelector('.mwi-labyrinth-grid-scale')).toBeNull();
        });
    });

    test('collapsing the bar closes the panel and hides the gear with the rest', () => {
        labyrinthClearRate.injectTileControls();
        q('settings-button').click();
        expect(open()).toBe(true);

        q('toggle').click();

        expect(open()).toBe(false);
        expect(
            q('settings-button').closest('span[style*="display: none"], span[style*="display:none"]')
        ).not.toBeNull();
    });

    test('the gear panel has a Beacons group with the four planner settings, and each flips its setting', () => {
        labyrinthClearRate.injectTileControls();
        const group = q('beacon-settings');
        expect(panel().contains(group)).toBe(true);
        expect(group.textContent).toContain('Beacons');
        const priority = q('beacon-priority');
        const routes = q('beacon-routes');
        const near = q('beacon-near-exit');
        const pathFirst = q('beacon-path-first');
        for (const el of [priority, routes, near, pathFirst]) {
            expect(group.contains(el)).toBe(true);
            expect(el.title.length).toBeGreaterThan(20);
        }
        expect(priority.value).toBe('rooms');
        expect(routes.value).toBe('2');
        expect([...routes.options].map((o) => o.value)).toEqual(['1', '2']);
        // Spread stays the panel's last item
        expect(panel().lastElementChild.textContent).toBe('Spread');

        priority.value = 'holes';
        priority.dispatchEvent(new Event('change'));
        expect(settings.map.get('labyrinthBeaconPriority')).toBe('holes');
        routes.value = '1';
        routes.dispatchEvent(new Event('change'));
        expect(settings.map.get('labyrinthBeaconRoutes')).toBe('1');

        configMock.setSetting.mockClear();
        near.click();
        expect(configMock.setSetting).toHaveBeenCalledWith('labyrinthBeaconNearExit', true);
        pathFirst.click();
        expect(configMock.setSetting).toHaveBeenCalledWith('labyrinthBeaconPathFirst', true);
    });

    test('a planner setting changed with a beacon plan on the map redraws it; with none it does not', () => {
        labyrinthClearRate.injectTileControls();
        const run = vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
        try {
            labyrinthClearRate._beaconPlanCells = null;
            labyrinthClearRate._stagedBeaconPlan = null;
            q('beacon-priority').dispatchEvent(new Event('change'));
            expect(run).not.toHaveBeenCalled();

            labyrinthClearRate._beaconPlanCells = { fills: [], centers: [] };
            q('beacon-priority').dispatchEvent(new Event('change'));
            q('beacon-routes').dispatchEvent(new Event('change'));
            q('beacon-near-exit').click();
            q('beacon-path-first').click();
            expect(run).toHaveBeenCalledTimes(4);
        } finally {
            run.mockRestore();
            labyrinthClearRate._beaconPlanCells = null;
        }
    });

    describe('planner settings changed from outside the toolbar', () => {
        afterEach(() => {
            settings.map.delete('labyrinthBeaconPriority');
            settings.map.delete('labyrinthBeaconRoutes');
        });
        const fire = (key, value) => {
            for (const w of settingWatchers.filter((x) => x.key === key)) w.cb(value);
        };

        test('each one redraws a shown plan and updates its toolbar control', () => {
            labyrinthClearRate.watchHalfSettings();
            labyrinthClearRate.injectTileControls();
            const run = vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
            try {
                labyrinthClearRate._beaconPlanCells = { fills: [], centers: [] };
                settings.map.set('labyrinthBeaconPriority', 'holes');
                fire('labyrinthBeaconPriority', 'holes');
                expect(q('beacon-priority').value).toBe('holes');
                settings.map.set('labyrinthBeaconRoutes', '1');
                fire('labyrinthBeaconRoutes', '1');
                expect(q('beacon-routes').value).toBe('1');
                configMock.getSetting.mockImplementation(() => false);
                expect(q('beacon-near-exit').textContent).toBe('Near way out: off');
                configMock.getSetting.mockImplementation((k) => k === 'labyrinthBeaconNearExit');
                fire('labyrinthBeaconNearExit', true);
                expect(q('beacon-near-exit').textContent).toBe('Near way out: on');
                configMock.getSetting.mockImplementation((k) => k === 'labyrinthBeaconPathFirst');
                fire('labyrinthBeaconPathFirst', true);
                expect(q('beacon-path-first').textContent).toBe('Path first: on');
                expect(run).toHaveBeenCalledTimes(4);
            } finally {
                run.mockRestore();
                labyrinthClearRate._beaconPlanCells = null;
                configMock.getSetting.mockImplementation(() => true);
                labyrinthClearRate.disable();
            }
        });

        test('with no plan shown the controls sync and nothing is drawn', () => {
            labyrinthClearRate.watchHalfSettings();
            labyrinthClearRate.injectTileControls();
            const run = vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
            try {
                labyrinthClearRate._beaconPlanCells = null;
                labyrinthClearRate._stagedBeaconPlan = null;
                settings.map.set('labyrinthBeaconPriority', 'holes');
                fire('labyrinthBeaconPriority', 'holes');
                expect(q('beacon-priority').value).toBe('holes');
                expect(run).not.toHaveBeenCalled();
            } finally {
                run.mockRestore();
                labyrinthClearRate.disable();
            }
        });

        test('a toolbar change replans exactly once even when the config also notifies', () => {
            labyrinthClearRate.watchHalfSettings();
            labyrinthClearRate.injectTileControls();
            const run = vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
            const realSet = configMock.setSettingValue;
            try {
                labyrinthClearRate._beaconPlanCells = { fills: [], centers: [] };
                // The real config notifies listeners synchronously inside the write
                configMock.setSettingValue = (key, value) => {
                    realSet(key, value);
                    fire(key, value);
                };
                q('beacon-priority').value = 'holes';
                q('beacon-priority').dispatchEvent(new Event('change'));
                expect(run).toHaveBeenCalledTimes(1);
            } finally {
                configMock.setSettingValue = realSet;
                run.mockRestore();
                labyrinthClearRate._beaconPlanCells = null;
                labyrinthClearRate.disable();
            }
        });

        test('the listeners are removed on disable', () => {
            labyrinthClearRate.watchHalfSettings();
            expect(settingWatchers.filter((w) => w.key.startsWith('labyrinthBeacon'))).toHaveLength(5);
            labyrinthClearRate.disable();
            expect(settingWatchers.filter((w) => w.key.startsWith('labyrinthBeacon'))).toHaveLength(0);
        });
    });

    test('the Beacon dots switch removes dots when off and restores them when on, without a replan', () => {
        configMock.getSetting.mockImplementation(() => true);
        labyrinthClearRate.injectTileControls();
        const run = vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
        try {
            const cellWith = (draw) => {
                const cell = document.createElement('div');
                document.body.appendChild(cell);
                draw(cell);
                return cell;
            };
            const dotOf = (cell) => cell.querySelector('[data-beacon-dot]');
            const now = cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, ''));
            const later = cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, '', { later: true }));
            const center = cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, true, 'B1'));
            const button = q('beacon-dots');
            expect(button.textContent).toBe('Beacon dots: on');

            configMock.setSetting.mockImplementation((key, value) => {
                configMock.getSetting.mockImplementation((k) => (k === key ? value : true));
            });
            button.click();
            expect(configMock.setSetting).toHaveBeenCalledWith('labyrinthBeaconDots', false);
            expect(button.textContent).toBe('Beacon dots: off');
            expect(dotOf(now)).toBeNull();
            expect(dotOf(later)).toBeNull();

            button.click();
            expect(button.textContent).toBe('Beacon dots: on');
            expect(dotOf(now).getAttribute('data-beacon-dot')).toBe('now');
            expect(dotOf(later).getAttribute('data-beacon-dot')).toBe('later');
            expect(dotOf(center)).toBeNull();
            expect(run).not.toHaveBeenCalled();
        } finally {
            run.mockRestore();
            configMock.setSetting.mockReset();
            labyrinthClearRate.disable();
        }
    });

    test('the plan follows the settings: fewest holes is what the beacon run plans with', () => {
        configMock.getSetting.mockImplementation(() => false);
        settings.map.set('labyrinthBeaconPriority', 'holes');
        expect(labyrinthClearRate.readBeaconPlanSettings()).toEqual({
            options: { priority: 'holes', routes: 2, nearExit: false },
            pathFirst: false,
        });
        settings.map.set('labyrinthBeaconRoutes', '9');
        expect(labyrinthClearRate.readBeaconPlanSettings().options.routes).toBe(2);
        settings.map.set('labyrinthBeaconRoutes', '3');
        expect(labyrinthClearRate.readBeaconPlanSettings().options.routes).toBe(2);
        settings.map.set('labyrinthBeaconRoutes', '1');
        expect(labyrinthClearRate.readBeaconPlanSettings().options.routes).toBe(1);
    });

    test('the panel is placed on screen under the gear', () => {
        labyrinthClearRate.injectTileControls();
        const gear = q('settings-button');
        vi.spyOn(gear, 'getBoundingClientRect').mockReturnValue({ left: 2, right: 24, top: 10, bottom: 30 });
        Object.defineProperty(panel(), 'offsetWidth', { configurable: true, value: 200 });

        gear.click();

        expect(panel().style.top).toBe('34px');
        expect(Number.parseFloat(panel().style.left)).toBeGreaterThanOrEqual(8);
    });
});

/**
 * A path mark on an unrevealed room is a guess ("Shroud?"); the message that reveals the room has to settle it
 * without another Path press.
 */
describe('path marks follow a reveal', () => {
    let judge;

    /** Index of a skilling room the beacon message lights up that the message before it did not show */
    const newlyShownSkillingIndex = () => {
        const before = buildLabyrinthUpdated('torchSpent').labyrinth.roomData.flat();
        const after = buildLabyrinthUpdated('beaconReveal').labyrinth.roomData.flat();
        return after.findIndex((room, i) => room?.skillHrid && !before[i]);
    };

    const markAt = (index, label) => {
        const overlay = document.createElement('div');
        overlay.className = 'mwi-labyrinth-path-overlay';
        overlay.dataset.tileIndex = String(index);
        overlay.dataset.pending = '1';
        const tag = document.createElement('div');
        tag.textContent = label;
        overlay.appendChild(tag);
        document.body.appendChild(overlay);
        return overlay;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
        judge = vi.spyOn(labyrinthClearRate, 'computeSkillingRoomClear');
        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('torchSpent'));
        labyrinthClearRate._pathThreshold = 0.7;
    });

    afterEach(() => {
        labyrinthClearRate.cancelAutoPath();
        clearTimeout(labyrinthClearRate.pruneTileTimer);
        clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.pruneTileTimer = null;
        labyrinthClearRate.autoTileTimer = null;
        judge.mockRestore();
        vi.useRealTimers();
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate._pathThreshold = null;
        document.body.innerHTML = '';
    });

    test('a "Shroud?" on a room the beacon reveals as clearable turns into a plain clear mark', () => {
        const index = newlyShownSkillingIndex();
        expect(index).toBeGreaterThanOrEqual(0);
        judge.mockReturnValue({ clearChance: 0.95 });
        const overlay = markAt(index, 'Shroud?');

        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('beaconReveal'));

        expect(overlay.textContent).toBe('');
        expect(overlay.dataset.pending).toBeUndefined();
        expect(overlay.style.border).toContain('2px solid');
    });

    test('a room the beacon reveals as unclearable is marked "Shroud", no longer a guess', () => {
        const index = newlyShownSkillingIndex();
        judge.mockReturnValue({ clearChance: 0.1 });
        const overlay = markAt(index, 'Shroud?');

        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('beaconReveal'));

        expect(overlay.textContent).toBe('Shroud');
        expect(overlay.dataset.pending).toBeUndefined();
    });

    test('a mark whose room is still unrevealed keeps its guess', () => {
        const stillDark = buildLabyrinthUpdated('beaconReveal')
            .labyrinth.roomData.flat()
            .findIndex((r) => r === null);
        expect(stillDark).toBeGreaterThanOrEqual(0);
        const overlay = markAt(stillDark, 'Shroud?');

        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('beaconReveal'));

        expect(overlay.textContent).toBe('Shroud?');
        expect(overlay.dataset.pending).toBe('1');
    });
});

/**
 * A room is 32 px wide on a phone at grid scale 1. The clear badge's longest readings and the path labels
 * ("Shroud?" is 36 px at 8 px with 3 px padding) overflowed it. happy-dom does no layout, so these check the
 * styles that keep the text whole and inside, not measured widths.
 */
describe('phone-sized room overlays', () => {
    const setMobile = (on) => settings.map.set('mobileMode', on ? 'on' : 'off');
    const badgeOf = (result) => {
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        labyrinthClearRate.appendTileBadge(cell, result);
        return cell.querySelector('.mwi-labyrinth-tile-badge') ?? cell.firstElementChild;
    };

    afterEach(() => {
        settings.map.delete('mobileMode');
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._labyrinth = null;
        labyrinthClearRate._pathThreshold = null;
    });

    test.each([
        [{ clearChance: 1, expectedSeconds: 19 }, '100', '19s'],
        [{ clearChance: 0.88, expectedSeconds: 125 }, '88', '125s'],
        [{ clearChance: 1, expectedSeconds: 5000 }, '100', '999+'],
        [{ clearChance: 0, expectedSeconds: Infinity }, '0', '999+'],
    ])(
        'on a phone the badge for %j is a full-width strip, split by a bar, with no percent sign',
        (result, pct, eta) => {
            setMobile(true);
            const badge = badgeOf(result);
            expect(badge.style.flexWrap).toBe('');
            expect(badge.style.padding).toBe('1px');
            expect(badge.style.gap).toBe('1px');
            expect(badge.style.width).toBe('100%');
            expect(badge.style.maxWidth).toBe('100%');
            expect(badge.style.left).toBe('0px');
            expect(badge.style.right).toBe('0px');
            expect(badge.style.overflow).toBe('');
            expect(badge.style.textOverflow).toBe('');
            expect([...badge.children].map((c) => c.textContent)).toEqual([pct, '|', eta]);
            // The floor is 6 px; the fix must not go lower
            expect(Number.parseFloat(badge.children[2].style.fontSize)).toBeGreaterThanOrEqual(6);
        }
    );

    test('on desktop the badge keeps its percent sign, padding and fonts', () => {
        setMobile(false);
        const badge = badgeOf({ clearChance: 1, expectedSeconds: 19 });
        expect(badge.style.flexWrap).toBe('');
        expect(badge.children[0].textContent).toBe('100%');
        expect(badge.children).toHaveLength(2);
        expect(badge.style.padding).toBe('1px 3px');
        expect(badge.style.gap).toBe('2px');
        expect(badge.style.maxWidth).toBe('calc(100% - 2px)');
        expect(badge.children[0].style.fontSize).toBe('9px');
        expect(badge.children[1].style.fontSize).toBe('8px');
    });

    // A desktop tile is 46 px; the corner badge fits 7 characters ("100% 99s"), not 8 ("100% 102s").
    test.each([
        [{ clearChance: 1, expectedSeconds: 102 }, true, '100', '102s'],
        [{ clearChance: 1, expectedSeconds: 5000 }, true, '100', '999+'],
        [{ clearChance: 0.06, expectedSeconds: Infinity }, false, '6%', '999+'],
        [{ clearChance: 0.994, expectedSeconds: 999 }, false, '99%', '999s'],
        [{ clearChance: 0.994, expectedSeconds: 99 }, false, '99%', '99s'],
        [{ clearChance: 1, expectedSeconds: 99 }, false, '100%', '99s'],
        [{ clearChance: 0, expectedSeconds: NaN }, false, '0%', '999+'],
        [{ clearChance: 0.1234, expectedSeconds: 1234 }, false, '12%', '999+'],
        [{ clearChance: undefined, expectedSeconds: undefined }, false, '0%', '999+'],
    ])('on desktop %j takes the strip form: %s (%s, %s)', (result, strip, pct, eta) => {
        setMobile(false);
        const badge = badgeOf(result);
        const texts = [...badge.children].map((c) => c.textContent);
        if (strip) {
            expect(texts).toEqual([pct, '|', eta]);
            expect(badge.style.left).toBe('0px');
            expect(badge.style.right).toBe('0px');
            expect(badge.style.width).toBe('100%');
            expect(badge.style.maxWidth).toBe('100%');
            // Desktop fonts are kept; only the layout changes
            expect(badge.children[0].style.fontSize).toBe('9px');
            expect(badge.children[2].style.fontSize).toBe('8px');
        } else {
            expect(texts).toEqual([pct, eta]);
            expect(badge.style.maxWidth).toBe('calc(100% - 2px)');
        }
    });

    test('badgeNeedsStrip decides from the length of the reading', () => {
        expect(badgeNeedsStrip(100, '102s')).toBe(true);
        expect(badgeNeedsStrip(100, '999+')).toBe(true);
        expect(badgeNeedsStrip(100, '1234s')).toBe(true);
        expect(badgeNeedsStrip(6, '999+')).toBe(false);
        expect(badgeNeedsStrip(99, '999+')).toBe(false);
        expect(badgeNeedsStrip(100, '99s')).toBe(false);
    });

    test('a long reading keeps the full reading on hover', () => {
        setMobile(false);
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        const result = { clearChance: 1, expectedSeconds: 102 };
        labyrinthClearRate.appendTileBadge(cell, result);
        expect(cell.__mwiPreviewResult).toBe(result);
    });

    test('the room still carries the full reading with its percent for the hover preview', () => {
        setMobile(true);
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        const result = {
            type: 'skilling',
            skillHrid: '/skills/milking',
            roomLevel: 10,
            clearChance: 0.88,
            expectedSeconds: 125,
            workPower: 10,
            progressPerSuccess: 10,
            successChance: 0.9,
            doubleChance: 0.1,
            attempts: 20,
            actionSeconds: 3,
        };
        labyrinthClearRate.appendTileBadge(cell, result);
        expect(cell.__mwiPreviewResult).toBe(result);
        const el = document.createElement('div');
        labyrinthClearRate.renderPreviewContent(el, {
            type: 'skilling',
            skillHrid: '/skills/milking',
            roomLevel: 10,
            ...result,
        });
        expect(el.textContent).toContain('88.0%');
    });

    const firstDraw = (label) => {
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        labyrinthClearRate.appendPathOverlay(cell, '#ff5252', label, { index: 0 });
        return cell.querySelector('.mwi-labyrinth-path-overlay > div');
    };
    const redraw = () => {
        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('torchSpent'));
        labyrinthClearRate._pathThreshold = 0.7;
        const before = buildLabyrinthUpdated('torchSpent').labyrinth.roomData.flat();
        const after = buildLabyrinthUpdated('beaconReveal').labyrinth.roomData.flat();
        const index = after.findIndex((room, i) => room?.skillHrid && !before[i]);
        const judge = vi.spyOn(labyrinthClearRate, 'computeSkillingRoomClear').mockReturnValue({ clearChance: 0.1 });
        const overlay = document.createElement('div');
        overlay.className = 'mwi-labyrinth-path-overlay';
        overlay.dataset.tileIndex = String(index);
        overlay.dataset.pending = '1';
        document.body.appendChild(overlay);
        labyrinthClearRate.onLabyrinthUpdated(buildLabyrinthUpdated('beaconReveal'));
        judge.mockRestore();
        return overlay.querySelector('div');
    };

    test('on a phone both draw paths use the 6 px, 1 px-padded label and keep the full text', () => {
        setMobile(true);
        vi.useFakeTimers();
        try {
            const first = firstDraw('Shroud?');
            const second = redraw();
            expect(first.textContent).toBe('Shroud?');
            expect(second.textContent).toBe('Shroud');
            for (const tag of [first, second]) {
                expect(tag.style.fontSize).toBe('6px');
                expect(tag.style.padding).toBe('0px 1px');
                expect(tag.style.whiteSpace).toBe('nowrap');
            }
        } finally {
            labyrinthClearRate.cancelAutoPath();
            vi.useRealTimers();
        }
    });

    test('on desktop both draw paths keep the 8 px, 3 px-padded label', () => {
        setMobile(false);
        vi.useFakeTimers();
        try {
            const first = firstDraw('Shroud?');
            const second = redraw();
            for (const tag of [first, second]) {
                expect(tag.style.fontSize).toBe('8px');
                expect(tag.style.padding).toBe('0px 3px');
            }
        } finally {
            labyrinthClearRate.cancelAutoPath();
            vi.useRealTimers();
        }
    });
});

describe('beacon tag beside a path tag', () => {
    const cellWith = (draw) => {
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        draw(cell);
        return cell;
    };
    const beaconTagOf = (cell) => cell.querySelector('.mwi-labyrinth-beacon-overlay [data-beacon-tag]');
    const drawPath = (cell) => labyrinthClearRate.appendPathOverlay(cell, '#ff5252', 'Shroud?', { index: 0 });
    const drawBeacon = (cell) => labyrinthClearRate.appendBeaconOverlay(cell, true, 'B1');

    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('a beacon tag alone keeps the top-right corner', () => {
        const tag = beaconTagOf(cellWith(drawBeacon));
        expect(tag.style.top).toBe('1px');
        expect(tag.style.right).toBe('1px');
    });

    test('with a Shroud? tag at the top-left, the beacon tag sits on the right edge below that row', () => {
        const cell = cellWith((c) => {
            drawPath(c);
            drawBeacon(c);
        });
        const path = cell.querySelector('.mwi-labyrinth-path-overlay > div');
        const tag = beaconTagOf(cell);
        expect(path.style.left).toBe('1px');
        expect(path.style.top).toBe('1px');
        expect(tag.style.right).toBe('1px');
        expect(tag.style.top).not.toBe('1px');
    });

    test('drawing the path tag after the beacon tag gives the same placement', () => {
        const cell = cellWith((c) => {
            drawBeacon(c);
            drawPath(c);
        });
        expect(beaconTagOf(cell).style.top).not.toBe('1px');
    });

    test('the beacon tag returns to the corner when the path overlay is removed', () => {
        const cell = cellWith((c) => {
            drawBeacon(c);
            drawPath(c);
        });
        cell.querySelector('.mwi-labyrinth-path-overlay').remove();
        labyrinthClearRate.placeBeaconTag(cell);
        expect(beaconTagOf(cell).style.top).toBe('1px');
    });
});

describe('shroud mark spans the room', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('Shroud and Shroud? span the top of the room, centered; a short mark keeps the corner', () => {
        for (const label of ['Shroud', 'Shroud?']) {
            const tag = labyrinthClearRate.buildPathTag('#ff5252', label);
            expect(tag.style.left).toBe('1px');
            expect(tag.style.right).toBe('1px');
            expect(tag.style.textAlign).toBe('center');
        }
        const short = labyrinthClearRate.buildPathTag('#57d08a', '?');
        expect(short.style.right).toBe('');
    });
});

describe('beacon coverage corner dots', () => {
    const setMobile = (on) => settings.map.set('mobileMode', on ? 'on' : 'off');
    const cellWith = (draw) => {
        const cell = document.createElement('div');
        document.body.appendChild(cell);
        draw(cell);
        return cell;
    };
    const dotOf = (cell) => cell.querySelector('[data-beacon-dot]');

    afterEach(() => {
        settings.map.delete('mobileMode');
        configMock.getSetting.mockImplementation(() => true);
        document.body.innerHTML = '';
        labyrinthClearRate._beaconPlanCells = null;
    });

    test('a room covered by a beacon placed now gets a filled dot at the bottom-left', () => {
        const dot = dotOf(cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, '')));
        expect(dot.getAttribute('data-beacon-dot')).toBe('now');
        expect(dot.style.background).toBe('#26d0aa');
        expect(dot.style.left).toBe('3px');
        expect(dot.style.bottom).toBe('3px');
    });

    test('a room covered only by a later beacon gets a ring', () => {
        const dot = dotOf(cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, '', { later: true })));
        expect(dot.getAttribute('data-beacon-dot')).toBe('later');
        expect(dot.style.borderWidth).toBe('2px');
        expect(dot.style.background).toBe('transparent');
    });

    test('a beacon center gets no dot', () => {
        expect(dotOf(cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, true, 'B1')))).toBeNull();
    });

    test('desktop dots are 8 px with a 2 px ring; a phone gets 6 px with a 1.5 px ring', () => {
        const desktop = dotOf(cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, '', { later: true })));
        expect([desktop.style.width, desktop.style.height]).toEqual(['8px', '8px']);
        setMobile(true);
        const phone = dotOf(cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, '', { later: true })));
        expect([phone.style.width, phone.style.left, phone.style.bottom]).toEqual(['6px', '2px', '2px']);
        expect(phone.style.borderWidth).toBe('1.5px');
    });

    test('clearing the beacon overlays removes the dots with them', () => {
        const cell = cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, ''));
        labyrinthClearRate.clearBeaconOverlays();
        expect(dotOf(cell)).toBeNull();
    });

    test('with the switch off, newly drawn coverage gets no dot', () => {
        configMock.getSetting.mockImplementation((key) => key !== 'labyrinthBeaconDots');
        expect(dotOf(cellWith((c) => labyrinthClearRate.appendBeaconOverlay(c, false, '')))).toBeNull();
    });
});

describe('the snapshot fingerprint and talismans', () => {
    const loadout = {
        name: 'Fighting',
        equipment: [{ itemHrid: '/items/sword', enhancementLevel: 5 }],
        talismanIdMap: { 1: 2624, 2: 0, 3: 0 },
    };
    const owned = (grade) => [{ id: 2624, slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/armor', grade }] }];

    afterEach(() => {
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
        ownedTalismans.list = [];
    });

    test('a reroll on a slotted talisman (same id, new lines) changes it', () => {
        Object.assign(gear.snapshots, { 1: loadout });
        ownedTalismans.list = owned(1);
        const before = labyrinthClearRate._snapshotContentFingerprint();
        ownedTalismans.list = owned(2);
        expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
    });

    test('a loadout that names no talismans keeps its fingerprint whatever is owned', () => {
        Object.assign(gear.snapshots, { 1: { ...loadout, talismanIdMap: { 1: 0, 2: 0, 3: 0 } } });
        ownedTalismans.list = [];
        const plain = labyrinthClearRate._snapshotContentFingerprint();
        ownedTalismans.list = owned(3);
        expect(labyrinthClearRate._snapshotContentFingerprint()).toBe(plain);
    });
});

describe('worn talismans of a room with no usable loadout', () => {
    const slotted = (grade) => [{ id: 9, slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/armor', grade }] }];

    afterEach(() => {
        ownedTalismans.slotted = [];
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
    });

    test('the cache key of a worn-kit room sees a reroll of a slotted talisman', () => {
        ownedTalismans.slotted = slotted(1);
        const before = labyrinthClearRate._fallbackWornPart(0);
        ownedTalismans.slotted = slotted(2);
        expect(labyrinthClearRate._fallbackWornPart(0)).not.toBe(before);
    });

    test('with none slotted the key part is what it was', () => {
        ownedTalismans.slotted = [];
        expect(labyrinthClearRate._fallbackWornPart(0)).not.toContain(':tl=');
    });

    test('the build fingerprint sees it too when a room fights with the worn kit', () => {
        // No monsters readable: nothing rules the worn kit out
        ownedTalismans.slotted = slotted(1);
        const before = labyrinthClearRate._snapshotContentFingerprint();
        ownedTalismans.slotted = slotted(2);
        expect(labyrinthClearRate._snapshotContentFingerprint()).not.toBe(before);
    });
});

describe('the labyrinth_updated path does its DOM work once per message', () => {
    const ROOMS = [
        [
            { roomType: '/labyrinth_room_types/combat', isCleared: false, entryCount: 3 },
            { roomType: '/labyrinth_room_types/combat', isCleared: false, entryCount: 1 },
        ],
        [
            { roomType: '/labyrinth_room_types/combat', isCleared: false, entryCount: 2 },
            { roomType: '/labyrinth_room_types/combat', isCleared: true, entryCount: 5 },
        ],
    ];
    let grid;
    let cells;

    const build = () => {
        document.body.innerHTML = '';
        const panel = document.createElement('div');
        panel.className = 'LabyrinthPanel_labyrinthPanel__fixture';
        grid = document.createElement('div');
        cells = [];
        for (let i = 0; i < 4; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell__fixture';
            grid.append(cell);
            cells.push(cell);
        }
        panel.append(grid);
        document.body.appendChild(panel);
    };
    const roomCellQueries = (spy) =>
        spy.mock.calls.filter(([selector]) => String(selector).includes('LabyrinthPanel_roomCell')).length;
    const rooms = (overrides = {}) =>
        ROOMS.map((row, y) => row.map((room, x) => ({ ...room, ...(overrides[`${x},${y}`] || {}) })));
    const message = (roomData, currentFloor = 4) => ({ labyrinth: { currentFloor, roomData } });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.currentFloor = 0;
        labyrinthClearRate._gridMemo = null;
        document.body.innerHTML = '';
    });

    test('the room grid is looked up once per message, and the memo is gone afterwards', () => {
        vi.useFakeTimers();
        build();
        const query = vi.spyOn(document, 'querySelectorAll');
        labyrinthClearRate.onLabyrinthUpdated(message(rooms()));
        expect(roomCellQueries(query)).toBe(1);
        expect(labyrinthClearRate._gridMemo).toBeNull();
        // Outside a message the lookup is live again
        query.mockClear();
        labyrinthClearRate.findRoomGridParent(4);
        expect(roomCellQueries(query)).toBe(1);
    });

    test('repeat-entry badges follow the rooms, and a room change redraws them', () => {
        vi.useFakeTimers();
        build();
        labyrinthClearRate.onLabyrinthUpdated(message(rooms()));
        const badgeText = () => cells.map((c) => c.querySelector('.mwi-labyrinth-attempt-badge')?.textContent ?? null);
        expect(badgeText()).toEqual(['3', null, '2', '5']);
        labyrinthClearRate.onLabyrinthUpdated(message(rooms({ '1,0': { entryCount: 4 }, '0,0': { entryCount: 1 } })));
        expect(badgeText()).toEqual([null, '4', '2', '5']);
        expect(document.querySelectorAll('.mwi-labyrinth-attempt-badge')).toHaveLength(3);
    });

    test('a floor change clears the tile overlays', () => {
        vi.useFakeTimers();
        build();
        labyrinthClearRate.onLabyrinthUpdated(message(rooms(), 4));
        const stale = document.createElement('div');
        stale.className = 'mwi-labyrinth-tile-badge';
        cells[1].append(stale);
        labyrinthClearRate._tileResults = new Map([['1,0', { chance: 0.5 }]]);
        labyrinthClearRate.onLabyrinthUpdated(message(rooms(), 5));
        expect(document.querySelectorAll('.mwi-labyrinth-tile-badge')).toHaveLength(0);
        expect(labyrinthClearRate._tileResults.size).toBe(0);
    });

    test('a handler that throws still drops the memo', () => {
        vi.useFakeTimers();
        build();
        vi.spyOn(labyrinthClearRate, 'injectOverlays').mockImplementation(() => {
            throw new Error('boom');
        });
        expect(() => labyrinthClearRate.onLabyrinthUpdated(message(rooms()))).toThrow('boom');
        expect(labyrinthClearRate._gridMemo).toBeNull();
    });
});

describe('Challenge Success and the 0.7 base (patch of 2026-12-04)', () => {
    const metrics = (over = {}) => ({
        skillLevelBonus: 0,
        efficiencyBonus: 0,
        actionSpeedBonus: 0,
        successBonus: 0,
        doubleProgressBonus: 0,
        gatheringBonus: 0,
        experienceBonus: 0,
        ...over,
    });
    const clear = (over) => labyrinthClearRate.computeSkillingClearWithParams(metrics(over), 100, 100);

    afterEach(() => {
        dataManagerMock.getInitClientData.mockReturnValue(null);
        for (const key of Object.keys(gear.snapshots)) delete gear.snapshots[key];
    });

    test('the room-level success is 70%', () => {
        expect(clear({}).successChance).toBeCloseTo(0.7, 10);
        expect(clear({}).successBase).toBe(0.7);
    });

    test('a success bonus (gear Challenge Success included) multiplies the 0.7 base', () => {
        expect(clear({ successBonus: 0.07 }).successChance).toBeCloseTo(0.7 * 1.07, 10);
    });

    test("a loadout's gear Challenge Success reaches the success buff, enhancement-scaled", () => {
        gear.snapshots[3] = {
            equipment: [
                { itemHrid: '/items/artificer_cape', itemLocationHrid: '/item_locations/back', enhancementLevel: 2 },
                { itemHrid: '/items/skilling_top', itemLocationHrid: '/item_locations/body' },
            ],
        };
        dataManagerMock.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/artificer_cape': {
                    equipmentDetail: {
                        noncombatStats: { cheesesmithingChallengeSuccess: 0.02, craftingChallengeSuccess: 0.02 },
                        noncombatEnhancementBonuses: { cheesesmithingChallengeSuccess: 0.001 },
                    },
                },
                '/items/skilling_top': { equipmentDetail: { noncombatStats: { skillingChallengeSuccess: 0.05 } } },
            },
            enhancementLevelTotalBonusMultiplierTable: { 2: 4 },
        });
        const success = (skill) =>
            labyrinthClearRate
                .getLoadoutEquipmentBuffs(3, skill)
                .find((b) => b.typeHrid === `/buff_types/${skill}_success`)?.ratioBoost;

        // 0.02 + 0.001 x 4 on the cape, 0.05 on the top
        expect(success('cheesesmithing')).toBeCloseTo(0.074, 10);
        expect(success('crafting')).toBeCloseTo(0.07, 10);
        expect(success('milking')).toBeCloseTo(0.05, 10);
    });

    // Explorer's Watch as the game sends it. Measured 2026-12-19: a +10 one made an enhancing room 0.0258 and a
    // foraging room 0.4188 beside 0.393 of gathering quantity, so it counts in every skill and adds
    const EXPLORERS = {
        itemDetailMap: {
            '/items/explorers_watch': {
                equipmentDetail: {
                    noncombatStats: { craftingEfficiency: 0.15, skillingChallengeDoubleProgress: 0.02 },
                    noncombatEnhancementBonuses: {
                        craftingEfficiency: 0.003,
                        skillingChallengeDoubleProgress: 0.0004,
                    },
                },
            },
        },
        enhancementLevelTotalBonusMultiplierTable: { 10: 14.5 },
    };

    test("a loadout's Challenge Double Progress reaches every skill's room", () => {
        gear.snapshots[3] = {
            equipment: [
                {
                    itemHrid: '/items/explorers_watch',
                    itemLocationHrid: '/item_locations/off_hand',
                    enhancementLevel: 10,
                },
            ],
        };
        dataManagerMock.getInitClientData.mockReturnValue(EXPLORERS);
        const double = (skill) =>
            labyrinthClearRate
                .getLoadoutEquipmentBuffs(3, skill)
                .filter((b) => b.typeHrid === '/buff_types/labyrinth_double_progress')
                .map((b) => b.flatBoost);
        for (const skill of ['crafting', 'foraging', 'enhancing']) {
            expect(double(skill)).toHaveLength(1);
            expect(double(skill)[0]).toBeCloseTo(0.0258, 10);
        }
    });

    test('worn Challenge Double Progress adds to the room chance once', () => {
        dataManagerMock.characterData = { characterSetting: {} };
        worn.map.set('/item_locations/off_hand', { itemHrid: '/items/explorers_watch', enhancementLevel: 10 });
        dataManagerMock.getInitClientData.mockReturnValue(EXPLORERS);
        const double = (skill) =>
            labyrinthClearRate.getSkillingMetrics(skill, `/action_types/${skill}`).doubleProgressBonus;
        try {
            expect(double('enhancing')).toBeCloseTo(0.0258, 10);
            expect(double('foraging')).toBeCloseTo(0.0258, 10);
        } finally {
            dataManagerMock.characterData = null;
            worn.map.clear();
        }
    });

    test('worn gear with no loadout adds Challenge Success to the room metrics', () => {
        dataManagerMock.characterData = { characterSetting: {} };
        worn.map.set('/item_locations/back', { itemHrid: '/items/artificer_cape', enhancementLevel: 0 });
        dataManagerMock.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/artificer_cape': {
                    equipmentDetail: { noncombatStats: { cheesesmithingChallengeSuccess: 0.02 } },
                },
            },
            enhancementLevelTotalBonusMultiplierTable: {},
        });
        try {
            expect(
                labyrinthClearRate.getSkillingMetrics('cheesesmithing', '/action_types/cheesesmithing').successBonus
            ).toBeCloseTo(0.02, 10);
            expect(labyrinthClearRate.getSkillingMetrics('milking', '/action_types/milking').successBonus).toBeCloseTo(
                0,
                10
            );
        } finally {
            dataManagerMock.characterData = null;
            worn.map.clear();
        }
    });
});

/**
 * The floor calculation runs up to the sim worker cap of room sims at once. What
 * has to hold is the same as when it ran one at a time: results land on their own
 * rooms, a cancel starts nothing new and writes nothing after it, and a floor
 * change never writes the old floor onto the new one.
 */
describe('floor calculation runs room sims side by side', () => {
    const IMP = '/monsters/imp';
    let workers;
    let spy;
    let pending;

    const mount = (levels) => {
        const parent = document.createElement('div');
        for (let i = 0; i < levels.length; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            parent.appendChild(cell);
        }
        document.body.appendChild(parent);
        labyrinthClearRate.roomData = [
            levels.map((lvl) => ({ monsterHrid: IMP, recommendedLevel: lvl, isCleared: false })),
        ];
        labyrinthClearRate.currentFloor = 3;
        labyrinthClearRate._autoCalcFingerprint = null;
        labyrinthClearRate.calculatedTileKeys = null;
        return parent;
    };

    beforeEach(async () => {
        const runner = await import('../combat-sim/combat-sim-runner.js');
        workers = runner.getMaxWorkers;
        workers.mockReturnValue(3);
        pending = [];
        spy = vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(
            (_hrid, lvl) =>
                new Promise((resolve) => {
                    pending.push({ lvl, resolve });
                })
        );
    });

    afterEach(() => {
        workers.mockReturnValue(1);
        vi.restoreAllMocks();
        document.body.innerHTML = '';
        labyrinthClearRate.roomData = null;
        labyrinthClearRate.combatCache.clear();
        labyrinthClearRate.tileCalcRunning = false;
        labyrinthClearRate._tileResults?.clear();
        labyrinthClearRate._simCancelRequested = false;
    });

    test('starts up to the worker cap at once and badges every room', async () => {
        const parent = mount([100, 110, 120, 130]);
        const pass = labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(spy).toHaveBeenCalledTimes(3);

        // One lands; the freed lane picks up the fourth room
        pending[1].resolve({ clearChance: 0.5, expectedSeconds: 10 });
        await vi.waitFor(() => expect(pending).toHaveLength(4));
        for (const entry of pending) entry.resolve({ clearChance: entry.lvl / 200, expectedSeconds: 10 });
        await pass;

        const badges = [...parent.children].map((cell) => cell.querySelector('.mwi-labyrinth-tile-badge'));
        expect(badges.every(Boolean)).toBe(true);
        expect(labyrinthClearRate._tileResults.size).toBe(4);
        expect(labyrinthClearRate._tileResults.get('3,0').clearChance).toBe(0.65);
        expect(labyrinthClearRate.tileCalcRunning).toBe(false);
    });

    test('two rooms of one fight are simmed once', async () => {
        mount([100, 100, 110]);
        const pass = labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        for (const entry of pending) entry.resolve({ clearChance: 0.7, expectedSeconds: 10 });
        await pass;
        expect(spy).toHaveBeenCalledTimes(2);
        expect(labyrinthClearRate._tileResults.size).toBe(3);
    });

    test('a cancel starts no new sim and writes nothing after it', async () => {
        const parent = mount([100, 110, 120, 130, 140]);
        const pass = labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(pending).toHaveLength(3));

        labyrinthClearRate.cancelTileCalculation();
        for (const entry of pending) entry.resolve({ clearChance: 0.9, expectedSeconds: 10 });
        await pass;

        expect(spy).toHaveBeenCalledTimes(3);
        expect(labyrinthClearRate._tileResults.size).toBe(0);
        expect(parent.querySelector('.mwi-labyrinth-tile-badge')).toBeNull();
        expect(labyrinthClearRate.tileCalcRunning).toBe(false);
    });

    test('sims still pending when the floor changes cannot write the old floor back', async () => {
        const parent = mount([100, 110, 120, 130]);
        const pass = labyrinthClearRate.runTileCalculation();
        await vi.waitFor(() => expect(pending).toHaveLength(3));

        labyrinthClearRate.onLabyrinthUpdated({ labyrinth: { currentFloor: 4, roomData: [[null]] } });
        for (const entry of pending) entry.resolve({ clearChance: 0.9, expectedSeconds: 10 });
        await pass;

        expect(spy).toHaveBeenCalledTimes(3);
        expect(labyrinthClearRate._tileResults.size).toBe(0);
        expect(labyrinthClearRate.calculatedTileKeys.size).toBe(0);
        expect(parent.querySelector('.mwi-labyrinth-tile-badge')).toBeNull();
    });

    test('a failed room does not stop its neighbours and is left for a retry', async () => {
        const parent = mount([100, 110]);
        const pass = labyrinthClearRate.runTileCalculation({ auto: true });
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        pending[0].resolve({ failed: true, clearChance: 0, expectedSeconds: Infinity });
        pending[1].resolve({ clearChance: 0.8, expectedSeconds: 10 });
        await pass;
        expect(parent.querySelectorAll('.mwi-labyrinth-tile-badge')).toHaveLength(1);
        expect(labyrinthClearRate.calculatedTileKeys.has('1,0')).toBe(true);
        expect(labyrinthClearRate.calculatedTileKeys.has('0,0')).toBe(false);
        clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.autoTileTimer = null;
    });
});

describe.each([
    ['a right clock', 0],
    ['a clock 3 hours fast', 3 * 3_600_000],
    ['a clock 3 hours slow', -3 * 3_600_000],
])('server stamps on %s', (_name, skew) => {
    const SERVER = Date.parse('2026-12-20T12:00:00.000Z');
    const at = (ms) => new Date(SERVER + ms).toISOString();
    /** The device reads `skew` off the server, and has heard the server's time once */
    const learn = () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        resetServerClock();
        learnServerClock(SERVER);
    };

    afterEach(() => {
        resetServerClock();
        vi.useRealTimers();
    });

    test('a room with a minute on the server deadline has a minute of attempts', () => {
        learn();
        const progress = { timeoutAt: at(60_000) };

        expect(labyrinthClearRate.attemptsLeftBeforeDeadline(progress, 5000, Date.now())).toBe(12);
    });
});

describe('the outcome record across a game patch', () => {
    const CYCLOPS = '/monsters/cyclops';
    const PATCH = Date.parse('2026-12-24T02:15:00Z');
    const KEY = `${CYCLOPS}@200`;
    const NOTHING = { roomType: '', recommendedLevel: 0, isCleared: false };
    const floor = (currentFloor, entryCount, isCleared = false) => ({
        startedAt: '2026-12-24T00:09:55.006Z',
        currentFloor,
        roomData: [[{ monsterHrid: CYCLOPS, recommendedLevel: 200, entryCount, isCleared }]],
    });
    const load = (data) => dataManagerMock.getInitClientData.mockReturnValue(data);
    const stored = (bucket) => ({
        version: 2,
        totals: { [KEY]: { subjectHrid: CYCLOPS, kind: 'combat', roomLevel: 200, ...bucket } },
        seen: {},
        baseline: null,
    });
    const tooltip = (clearChance = 0.5) => {
        const el = document.createElement('div');
        labyrinthClearRate.currentFloor = 0;
        labyrinthClearRate.renderPreviewContent(el, {
            type: 'combat',
            monsterHrid: CYCLOPS,
            monsterName: 'Cyclops',
            roomLevel: 200,
            clearChance,
            trials: 100,
        });
        return el.textContent;
    };

    beforeEach(() => {
        window.happyDOM.setURL('https://www.milkywayidle.com/game');
        server.test = false;
        db.map.clear();
        db.unavailable = false;
        db.hold = null;
        labyrinthClearRate.forgetOutcomes();
        labyrinthClearRate.combatCache.clear();
        load(beforePatchData());
        vi.setSystemTime(PATCH - 3_600_000);
    });
    afterEach(() => {
        labyrinthClearRate.forgetOutcomes();
        load(null);
        window.happyDOM.setURL('about:blank');
        server.test = true;
        vi.useRealTimers();
    });

    /** A record an older build left: 40 fights, 30 won, counted into last before the patch */
    const oldRecord = () =>
        db.map.set(
            'settings:labyrinthFightOutcomes_me',
            stored({ attempts: 40, clears: 30, predicted: 0.7, updatedAt: PATCH - 86_400_000 })
        );
    const patchLands = () => {
        vi.setSystemTime(PATCH + 3_600_000);
        load(afterPatchData());
    };
    /** Four fights and one win, all surely under the new rules */
    const fightOn = async () => {
        await labyrinthClearRate.recordOutcomes(floor(4, 0));
        await labyrinthClearRate.recordOutcomes(floor(4, 4));
        await labyrinthClearRate.recordOutcomes(floor(4, 4, true));
    };

    test('fights from before the patch are kept, counted out of the reading, and still on offer', async () => {
        oldRecord();
        patchLands();
        await fightOn();

        expect(labyrinthClearRate._outcomes[KEY]).toMatchObject({ attempts: 44, clears: 31 });
        const current = await labyrinthClearRate.accuracySnapshot();
        expect(current.summary).toMatchObject({ attempts: 4, clears: 1 });
        expect(current.leftOut).toMatchObject({
            older: 40,
            unknown: 0,
            text: '40 fights from before the patch not counted',
        });
        const earlier = await labyrinthClearRate.accuracySnapshot({ earlier: true });
        expect(earlier.summary).toMatchObject({ attempts: 40, clears: 30 });
        expect(earlier.earlier).toBe(true);
    });

    test('the old fights are not judged by a sim of the new rules', async () => {
        oldRecord();
        patchLands();
        const live = vi.spyOn(labyrinthClearRate, 'predictedClearChance').mockReturnValue(0.1);
        const { rows } = await labyrinthClearRate.accuracySnapshot({ earlier: true });
        // The rate stored last says nothing of which of the 40 it was made for
        expect(rows[0]).toMatchObject({ predicted: null, now: null, verdict: 'not judged' });
        expect(live).not.toHaveBeenCalled();
        live.mockRestore();
    });

    test('the tile tooltip compares its prediction with the current rules only', async () => {
        oldRecord();
        patchLands();
        await labyrinthClearRate.loadOutcomes();
        expect(tooltip()).not.toContain('Actually Cleared');
        expect(tooltip()).toContain('Older Fights40 not counted');

        await fightOn();
        expect(tooltip()).toContain('Actually Cleared1/4 (25%)');
        expect(tooltip()).toContain('Older Fights40 not counted');
    });

    test('a fight counted keeps the version that predicted it, through a save and a load', async () => {
        patchLands();
        vi.stubGlobal('GM_info', { script: { version: '9.9.9' } });
        const live = vi.spyOn(labyrinthClearRate, 'predictedClearChance').mockReturnValue(0.25);
        await fightOn();
        live.mockRestore();
        vi.unstubAllGlobals();
        labyrinthClearRate.forgetOutcomes();
        const { rows } = await labyrinthClearRate.accuracySnapshot();
        expect(rows).toMatchObject([{ attempts: 4, predictedBy: expect.stringContaining('9.9.9') }]);
    });

    test('the tile tooltip judges by the odds at the time, not by the ones it shows for today', async () => {
        patchLands();
        const live = vi.spyOn(labyrinthClearRate, 'predictedClearChance').mockReturnValue(0.25);
        await fightOn();
        // Four at 25%, one won, as the sim said then; today's sim says 99%
        expect(tooltip(0.99)).toContain('Actually Cleared1/4 (25%)Predicted Then25%');
        expect(tooltip(0.99)).not.toContain('sim too');

        // Two more with no odds at the time are counted, and said not to be judged
        live.mockReturnValue(null);
        await labyrinthClearRate.recordOutcomes(floor(5, 0));
        await labyrinthClearRate.recordOutcomes(floor(5, 2));
        live.mockRestore();
        expect(tooltip(0.99)).toContain('Actually Cleared1/6 (17%)Predicted Then25%, got 1/4');
    });

    test('an item added since keeps the count, and a new release starts it again under its own name', async () => {
        patchLands();
        await fightOn();
        const added = afterPatchData({ versionTimestamp: '2026-12-30T10:00:00.123456789Z' });
        added.itemDetailMap['/items/new_sword'] = { equipmentDetail: { combatStats: { stabAccuracy: 2 } } };
        load(added);
        expect((await labyrinthClearRate.accuracySnapshot()).summary).toMatchObject({ attempts: 4, clears: 1 });

        load({ ...added, gameVersion: 'v1.20270115.0' });
        const { summary, leftOut } = await labyrinthClearRate.accuracySnapshot();
        expect(summary.attempts).toBe(0);
        expect(leftOut).toMatchObject({
            older: 0,
            earlierVersion: 4,
            unknown: 0,
            text: '4 fights from an earlier game version not counted',
        });
        expect(tooltip()).toContain('Older Fights4 not counted');
    });

    test('entries read after the patch on a floor last read before it are counted as unknown', async () => {
        await labyrinthClearRate.recordOutcomes(floor(3, 0));
        await labyrinthClearRate.recordOutcomes(floor(3, 2));
        patchLands();
        // Three more, and nothing says on which side of the restart; then the win those entries led to
        await labyrinthClearRate.recordOutcomes(floor(3, 5));
        await labyrinthClearRate.recordOutcomes(floor(3, 5, true));

        const { summary, leftOut } = await labyrinthClearRate.accuracySnapshot();
        expect(summary.attempts).toBe(0);
        expect(summary.clears).toBe(0);
        expect(leftOut).toMatchObject({ older: 2, unknown: 3 });
        expect(labyrinthClearRate._outcomes[KEY]).toMatchObject({ attempts: 5, clears: 1 });
    });

    test('a finished room counts only when it was entered under the same data', async () => {
        const entered = labyrinthClearRate.rulesSighting();
        const result = { subjectHrid: CYCLOPS, kind: 'combat', roomLevel: 200, cleared: true, seconds: 30 };
        patchLands();
        await labyrinthClearRate.recordRoomResult({ ...result, rulesSighting: entered });
        expect(labyrinthClearRate._outcomes[KEY].byRules).toBeUndefined();

        await labyrinthClearRate.recordRoomResult({ ...result, rulesSighting: labyrinthClearRate.rulesSighting() });
        expect(Object.values(labyrinthClearRate._outcomes[KEY].byRules)).toHaveLength(1);
        expect(labyrinthClearRate._outcomes[KEY].rooms).toBe(2);
        expect(Object.values(labyrinthClearRate._outcomes[KEY].byRules)[0].rooms).toBe(1);
    });

    test('a mark taken before the patch does not bring the old fights back', async () => {
        oldRecord();
        await labyrinthClearRate.markOutcomeBaseline();
        patchLands();
        await fightOn();
        const { summary, leftOut } = await labyrinthClearRate.accuracySnapshot({ since: true });
        expect(summary).toMatchObject({ attempts: 4, clears: 1 });
        expect(leftOut).toMatchObject({ older: 0, unknown: 0 });
    });

    test('nothing is lost or counted twice when two devices merge, in either order', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        oldRecord();
        patchLands();
        await fightOn();
        const mine = structuredClone(db.map.get('settings:labyrinthFightOutcomes_me'));
        // The other device runs a build from before the stamps and has counted more
        const theirs = stored({ attempts: 60, clears: 41, updatedAt: PATCH + 7_200_000 });

        for (const merged of [merge(mine, theirs), merge(theirs, mine)]) {
            expect(merged.totals[KEY]).toMatchObject({ attempts: 60, clears: 41, attemptsBeforePatch: 40 });
            db.map.set('settings:labyrinthFightOutcomes_me', structuredClone(merged));
            labyrinthClearRate.forgetOutcomes();
            const { summary, leftOut } = await labyrinthClearRate.accuracySnapshot();
            expect(summary).toMatchObject({ attempts: 4, clears: 1 });
            // The older build's sixteen more could be from either side
            expect(leftOut).toMatchObject({ older: 40, unknown: 16 });
        }
    });

    test('a Reset is not undone by a peer’s counts under the current rules', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const { merge } = mergeForKey('settings', 'labyrinthFightOutcomes_me');
        patchLands();
        await fightOn();
        const peer = structuredClone(db.map.get('settings:labyrinthFightOutcomes_me'));
        const reset = {
            ...stored({ attempts: 1, clears: 0, updatedAt: PATCH + 9_000_000 }),
            clearedAt: PATCH + 8_000_000,
        };
        for (const merged of [merge(peer, reset), merge(reset, peer)]) {
            expect(merged.totals[KEY]).toEqual(reset.totals[KEY]);
        }
    });

    test('with no game data loaded nothing is current, and nothing is lost', async () => {
        oldRecord();
        patchLands();
        load(null);
        await labyrinthClearRate.recordOutcomes({ ...floor(4, 1), roomData: [[NOTHING]] });
        const { summary, leftOut } = await labyrinthClearRate.accuracySnapshot();
        expect(summary.attempts).toBe(0);
        expect(leftOut.older).toBe(40);
    });
});

const { default: webSocketMock } = await import('../../core/websocket.js');
const { default: roomLogsFeature, labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');
const { default: labFightRecorder } = await import('./labyrinth-fight-recorder.js');

describe('rooms simmed while the map is hidden', () => {
    const IMP = '/monsters/imp';
    const KEY = `${IMP}@90`;
    /** The state one scenario runs on */
    let game;
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const update = async () => {
        const message = {
            labyrinth: {
                startedAt: '2026-12-29T10:00:00Z',
                isActive: !game.ended,
                currentFloor: 2,
                pathData: game.ended ? [] : [{ x: game.at, y: 0 }, ...(game.next ? [{ x: 2, y: 0 }] : [])],
                roomData: !game.ended && [
                    [
                        game.won
                            ? { isCleared: true, entryCount: 0 }
                            : { monsterHrid: IMP, recommendedLevel: 90, entryCount: game.entries },
                        { roomType: '/labyrinth_room_types/treasure' },
                        game.next ?? null,
                    ],
                ],
            },
        };
        message.labyrinth.roomData ||= [];
        labyrinthClearRate.onLabyrinthUpdated(message);
        labyrinthRoomLogs.onLabyrinthUpdated(message);
        await settle();
    };
    const steps = {
        enter: async () => {
            await steps.count();
            await steps.battle();
        },
        // The server counts the entry, puts the room's gear on, and starts the fight about three seconds later
        count: () => {
            game.entries += 1;
            return update();
        },
        battle: async (message = {}) => {
            labyrinthClearRate.fightBegan(message);
            await settle();
        },
        oldGearOdds: () => (game.result = { clearChance: 0.5 }),
        swap: () => {
            game.build = 'other';
            game.result = { clearChance: 0.75 };
            worn.map = new Map([['/item_locations/head', { itemHrid: '/items/x' }]]);
            labyrinthClearRate._onWornItemsMaybeChanged({
                endCharacterItems: [{ itemLocationHrid: '/item_locations/head' }],
            });
        },
        win: () => {
            game.won = true;
            game.at = 1;
            return update();
        },
        leave: () => {
            game.at = 1;
            return update();
        },
        end: () => {
            game.ended = true;
            return update();
        },
        // The auto pass's own delay, and one retry
        wait: () => vi.advanceTimersByTimeAsync(3500),
        done: async () => {
            game.release?.();
            await settle();
        },
        gear: () => (game.build = 'other'),
        off: () => {
            game.on = false;
            for (const { key, cb } of [...settingWatchers]) if (key === 'labyrinthSimHiddenRooms') cb(false);
        },
        busy: () => (labyrinthClearRate.recommendRunning = true),
        idle: () => (labyrinthClearRate.recommendRunning = false),
        mark: () => labyrinthClearRate.markOutcomeBaseline(),
        reset: () => labyrinthClearRate.resetOutcomes(),
        stop: () => {
            labyrinthClearRate.cancelRunningSims();
            game.result = { failed: true, cancelled: true };
            return steps.done();
        },
        // Simulate pressed in the Combat Sim, which ends every sim under way before its own
        simulate: async () => {
            const { result } = game;
            game.result = { failed: true, cancelled: true };
            cancelSpy.inFlight = true;
            await steps.done();
            game.result = result;
        },
        simulated: () => (cancelSpy.inFlight = false),
        // The room log's half: a fight begins, goes on for a while and is lost
        fight: async () => {
            await steps.count();
            await steps.begin();
        },
        begin: async () => {
            const message = {
                players: [{ combatDetails: { maxHitpoints: 500, currentHitpoints: 500 } }],
                monsters: [{ hrid: IMP, combatDetails: { maxHitpoints: 900, currentHitpoints: 900, combatLevel: 90 } }],
            };
            // Two listeners of one message, in either order
            if (!game.logFirst) await steps.battle(message);
            labyrinthRoomLogs.onNewBattle(message);
            if (game.logFirst) await steps.battle(message);
        },
        lose: async (seconds = 10, end = 0) => {
            const unit = (cHP, mHP) => ({ 0: { cHP, mHP, atkCounter: 1, dmgCounter: 1 } });
            for (let second = 1; second <= seconds; second++) {
                await vi.advanceTimersByTimeAsync(1000);
                labyrinthRoomLogs.onBattleUpdated({
                    pMap: unit(second < seconds ? 400 : end, 500),
                    mMap: unit(700, 900),
                });
            }
        },
        loseAtOnce: () => steps.lose(1),
        file: () => labyrinthRoomLogs.resolveFight('stale'),
        goOn: () => steps.lose(3, 400),
        good: () => game.odds.set(game.inputs(), { clearChance: 0.9 }),
        bad: () => game.odds.set(game.inputs(), { clearChance: 0.2 }),
        failing: () => (game.result = { failed: true }),
    };

    beforeEach(() => {
        vi.useFakeTimers();
        game = { on: true, entries: 0, won: false, at: 0, build: 'mine', release: null, result: { clearChance: 0.75 } };
        db.map.clear();
        labyrinthClearRate.forgetOutcomes();
        labyrinthClearRate.roomData = null;
        // Without settings of the character no room's loadout is looked up
        dataManagerMock.characterData = { characterSetting: {} };
        configMock.getSetting.mockImplementation((key) => key !== 'labyrinthSimHiddenRooms' || game.on);
        dataManagerMock.getInitClientData.mockReturnValue(afterPatchData());
        vi.spyOn(labyrinthClearRate, '_snapshotContentFingerprint').mockImplementation(() => game.build);
        const odds = new Map();
        const now = () => labyrinthClearRate._hiddenInputs(IMP, 90);
        Object.assign(game, { odds, inputs: now });
        for (const reader of ['peekCombatClear', 'getCachedCombatResult']) {
            vi.spyOn(labyrinthClearRate, reader).mockImplementation(() => odds.get(now()) ?? null);
        }
        vi.spyOn(labyrinthClearRate, 'computeCombatClear').mockImplementation(async () => {
            const inputs = now();
            if (odds.has(inputs)) return odds.get(inputs);
            await new Promise((resolve) => (game.release = resolve));
            if (!game.result.failed && now() === inputs) odds.set(inputs, game.result);
            return game.result;
        });
        labyrinthClearRate.watchHalfSettings();
    });
    afterEach(() => {
        dataManagerMock.characterData = null;
        worn.map = new Map();
        labyrinthClearRate._wornSignature = undefined;
        labyrinthClearRate.endSimEpoch();
        labyrinthClearRate._hiddenRunning = false;
        labyrinthClearRate._hiddenLost = false;
        labyrinthClearRate._simCancelRequested = false;
        cancelSpy.inFlight = false;
        labyrinthClearRate.recommendRunning = false;
        labyrinthClearRate._settingUnsubs?.forEach((off) => off());
        labyrinthClearRate._settingUnsubs = null;
        labyrinthClearRate.forgetOutcomes();
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._pathData = null;
        labyrinthClearRate.currentFloor = 0;
        clearTimeout(labyrinthClearRate.autoTileTimer);
        labyrinthClearRate.autoTileTimer = null;
        configMock.getSetting.mockImplementation((key) => key !== 'labyrinthSimHiddenRooms');
        dataManagerMock.getInitClientData.mockReturnValue(null);
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    test.each([
        // [what, steps, sims, entries, clears, judged, judged clears]
        ['done before the fight ends', 'enter wait done win', 1, 1, 1, 1, 1],
        ['done after it was won and left', 'enter wait win done', 1, 1, 1, 1, 1],
        ['won before the sim could start', 'busy enter win wait idle wait done', 1, 1, 1, 1, 1],
        ['two tries on one sim', 'enter wait enter done', 1, 2, 0, 2, 0],
        ['a later try is judged as it is counted', 'enter wait done enter win', 1, 2, 1, 2, 1],
        ['gear changed while the sim ran on what the fight had', 'enter wait gear done win', 2, 1, 1, 1, 1],
        ['a sim on other gear than the fight had', 'busy enter gear wait idle wait done win', 1, 1, 1, 0, 0],
        ['gear put on for the room before its fight', 'count swap wait done battle win', 1, 1, 1, 1, 1],
        ['and its sim still running as the fight begins', 'count swap wait battle done win', 1, 1, 1, 1, 1],
        [
            'odds of the gear worn before the swap',
            'count oldGearOdds wait done swap wait done battle win',
            2,
            1,
            1,
            1,
            1,
        ],
        ['a fight that was not seen to begin', 'count wait done win', 1, 1, 1, 0, 0],
        ['a mark set in between', 'enter wait mark done win', 1, 1, 1, 0, 0],
        ['a Reset in between', 'enter wait reset done', 1, 0, 0, 0, 0],
        ['Stop pressed, and not begun again', 'enter wait stop wait win wait', 1, 1, 1, 0, 0],
        [
            'lost to the Combat Sim, begun again after it',
            'enter wait simulate wait simulated wait done win',
            2,
            1,
            1,
            1,
            1,
        ],
        [
            'lost to it more often than a sim may fail',
            `enter wait ${'simulate simulated wait '.repeat(3)}done win`,
            4,
            1,
            1,
            1,
            1,
        ],
        ['a sim that cannot run is given up', 'enter failing wait done wait done wait done wait', 3, 1, 0, 0, 0],
        ['switched off meanwhile', 'enter wait off done win', 1, 1, 1, 0, 0],
        ['off', 'off enter wait win wait', 0, 1, 1, 0, 0],
    ])('%s', async (_what, script, sims, attempts, clears, judged, judgedClears) => {
        await update();
        for (const step of script.split(' ')) await steps[step]();
        const started = labyrinthClearRate.computeCombatClear.mock.calls.length;
        expect(started).toBe(sims);
        const bucket = labyrinthClearRate._outcomes[KEY] ?? {};
        const read = (one) => [
            one?.attempts ?? 0,
            one?.clears ?? 0,
            one?.fullKitJudged ?? 0,
            one?.fullKitJudgedClears ?? 0,
            one?.fullKitExpected ?? 0,
        ];
        const expected = [attempts, clears, judged, judgedClears, judged * 0.75];
        expect(read(bucket)).toEqual(expected);
        expect(read(Object.values(bucket.byRules ?? {})[0])).toEqual(expected);
        // What a reload would read
        const saved = db.map.get('settings:labyrinthFightOutcomes_me');
        expect(read(saved.totals[KEY])).toEqual(expected);
    });

    describe.each([
        ['the sim pass hears of a fight first', false],
        ['the room log does', true],
    ])(
        'a recorded fight has the odds of what it was fought in, and says if the record judged it; %s',
        (_who, logFirst) => {
            beforeEach(async () => {
                // The source the calculator itself hands to the room log
                const use = vi.spyOn(roomLogsFeature, 'useSimSource');
                labyrinthClearRate.unregisterHandlers = [];
                const { default: observer } = await import('../../core/dom-observer.js');
                observer.onClass.mockImplementation(() => () => {});
                labyrinthClearRate.initialize();
                const [[source]] = use.mock.calls;
                labyrinthClearRate.disable();
                labyrinthClearRate.watchHalfSettings();
                roomLogsFeature.useSimSource(source);
                vi.spyOn(labyrinthRoomLogs, 'inLabyrinthFight').mockReturnValue(true);
                vi.spyOn(labyrinthRoomLogs, 'renderIfOpen').mockImplementation(() => {});
                labFightRecorder.clearRecording();
                game.logFirst = logFirst;
            });
            afterEach(() => {
                clearTimeout(labyrinthRoomLogs.fightTimer);
                Object.assign(labyrinthRoomLogs, { fight: null, activeSession: null, labContext: null, sessions: [] });
                labyrinthRoomLogs.waitingFights.clear();
                roomLogsFeature.useSimSource(null);
                labFightRecorder.clearRecording();
            });

            test.each([
                // [what, steps, [odds, judged by the record] of each fight kept]
                ['a sim done after the fight was filed', 'fight lose file wait done', [[0.75, true]]],
                ['a sim done while it goes on', 'fight wait done lose file', [[0.75, true]]],
                [
                    'two tries on one sim',
                    'fight lose fight wait done lose file',
                    [
                        [0.75, true],
                        [0.75, true],
                    ],
                ],
                [
                    'other gear for the second try, its odds known: the first keeps none',
                    'fight lose gear good count begin lose file',
                    [
                        [null, undefined],
                        [0.9, true],
                    ],
                ],
                [
                    'the second try over too soon to be kept: its odds go to no other',
                    'fight lose gear fight loseAtOnce file done oldGearOdds wait done',
                    [[0.75, true]],
                ],
                [
                    'odds known for both, each its own',
                    'bad fight lose gear good fight lose file',
                    [
                        [0.2, true],
                        [0.9, true],
                    ],
                ],
                [
                    'gear changed while it goes on, and odds of that gear',
                    'off fight gear good lose file',
                    [[null, false]],
                ],
                ['its sim stopped', 'fight lose file wait stop', [[null, false]]],
                ['its sim stopped while it goes on', 'fight wait stop lose file', [[null, false]]],
                ['its sim given up', `fight lose file failing ${'wait done '.repeat(3)}wait`, [[null, false]]],
                [
                    'a second try after that',
                    `fight lose file failing ${'wait done '.repeat(3)}fight lose file`,
                    [
                        [null, false],
                        [null, false],
                    ],
                ],
                ['the setting switched off while it waits', 'fight lose file wait off done', [[null, false]]],
                ['odds that came between the entry and the fight', 'off count good begin lose file', [[0.9, true]]],
                ['odds gone between the entry and the fight', 'off good count gear begin lose file', [[null, false]]],
            ])('%s', async (_what, script, expected) => {
                await update();
                for (const step of script.split(' ')) await steps[step]();
                const kept = labFightRecorder.recordedAttempts();
                expect(kept.map((fight) => [fight.predicted, fight.recordJudged])).toEqual(expected);
            });

            test.each([
                // [what, steps, [odds, judged by the record] of each fight, the record: entries, judged, expected]
                ['one gear throughout', 'good count begin lose file', [[0.9, true]], [1, 1, 0.9]],
                [
                    'gear put on for the room, its odds known',
                    'good count gear bad begin lose',
                    [[0.2, true]],
                    [1, 1, 0.2],
                ],
                ['gear put on for the room, its odds not', 'good count gear begin lose', [[null, false]], [1, 0, 0]],
                ['won in it', 'good count gear bad begin lose file win', [[0.2, true]], [1, 1, 0.2]],
                [
                    'each try in its own gear',
                    'good count begin lose count gear bad begin lose',
                    [
                        [0.9, true],
                        [0.2, true],
                    ],
                    [2, 2, 1.1],
                ],
                ['the fight told of before its entry', 'good begin count lose', [[0.9, true]], [1, 1, 0.9]],
                [
                    'the same for a second try in other gear',
                    'good begin count lose gear bad begin count lose',
                    [
                        [0.9, true],
                        [0.2, true],
                    ],
                    [2, 2, 1.1],
                ],
                [
                    'its entry told of only seconds after it began, and so for the next',
                    'good begin goOn count lose begin goOn count lose leave',
                    [
                        [0.9, true],
                        [0.9, true],
                    ],
                    [2, 2, 1.8],
                ],
                [
                    'the same with other gear for the next: the first is not sure any more',
                    'good begin goOn count lose gear bad begin goOn count lose leave',
                    [
                        [0.9, undefined],
                        [0.2, true],
                    ],
                    [2, 1, 0.2],
                ],
                [
                    'a fight whose entry was counted before a reload, then one of its own',
                    'good begin lose count gear bad begin lose',
                    [
                        [0.9, undefined],
                        [0.2, true],
                    ],
                    [1, 1, 0.2],
                ],
                [
                    'a fight that began too long after its entry to be sure of, in other gear',
                    'good count gear bad wait wait wait begin lose count begin lose',
                    [
                        [0.2, true],
                        [0.2, true],
                    ],
                    [2, 1, 0.2],
                ],
                [
                    'the same in the gear it was entered in',
                    'good count wait wait wait begin lose leave',
                    [[0.9, true]],
                    [1, 1, 0.9],
                ],
                ['left without a fight', 'good count leave', [], [1, 1, 0.9]],
                ['left without a fight, the gear already put on', 'good count gear bad leave', [], [1, 1, 0.9]],
                ['the run ended before the fight', 'good count end', [], [1, 1, 0.9]],
                ['entered again without a fight', 'good count count begin lose', [[0.9, true]], [2, 2, 1.8]],
                ['won in a fight not seen', 'good count win', [], [1, 1, 0.9]],
                ['won in a fight not seen, in other gear', 'good count gear bad win', [], [1, 0, 0]],
                ['left without a fight, and no odds', 'count leave', [], [1, 0, 0]],
                ['a mark set before the fight', 'good count mark begin lose', [[0.9, false]], [1, 0, 0]],
            ])('the record judges by what the fight began in: %s', async (_what, script, expected, record) => {
                await steps.off();
                await update();
                for (const step of script.split(' ')) await steps[step]();
                steps.file();
                const kept = labFightRecorder.recordedAttempts();
                expect(kept.map((fight) => [fight.predicted, fight.recordJudged])).toEqual(expected);
                for (const totals of [
                    labyrinthClearRate._outcomes,
                    db.map.get('settings:labyrinthFightOutcomes_me').totals,
                ]) {
                    const bucket = totals[KEY];
                    const read = [bucket.attempts, bucket.fullKitJudged ?? 0, bucket.fullKitExpected ?? 0];
                    expect(read.map((value) => +value.toFixed(6))).toEqual(record);
                }
            });
        }
    );

    test.each([
        ['nothing queued', null, [IMP]],
        ['a skilling room', { skillHrid: '/skills/milking', recommendedLevel: 90 }, [IMP]],
        ['a monster room', { monsterHrid: '/monsters/other', recommendedLevel: 80 }, [IMP, '/monsters/other']],
        ['a queued room that cannot be read', new Error('no'), [IMP]],
    ])('the room being fought is simmed with %s after it', async (_what, next, simmed) => {
        if (next instanceof Error) {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            vi.spyOn(labyrinthClearRate, 'queuedRoom').mockImplementation(() => {
                throw next;
            });
        } else game.next = next;
        // Odds by room here, not one for all
        labyrinthClearRate.peekCombatClear.mockImplementation(() => null);
        await update();
        for (const step of 'enter wait done done win'.split(' ')) await steps[step]();
        const asked = labyrinthClearRate.computeCombatClear.mock.calls.map(([hrid]) => hrid);
        expect([...new Set(asked)]).toEqual(simmed);
        expect(labyrinthClearRate._outcomes[KEY]).toMatchObject({ attempts: 1, clears: 1, fullKitJudged: 1 });
    });

    test.each([
        ['no loadout', 0, false, IMP],
        ['a loadout with a saved copy', 7, true, IMP],
        ['a loadout with none, which goes on only as the room is entered', 7, false, undefined],
    ])('the queued room is simmed ahead, or not, with %s', (_what, loadout, saved, want) => {
        const room = { monsterHrid: IMP, recommendedLevel: 90 };
        labyrinthClearRate.roomData = [[{ isCleared: true }, room]];
        labyrinthClearRate._pathData = [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
        ];
        vi.spyOn(labyrinthClearRate, 'getLabyrinthLoadoutId').mockReturnValue(loadout);
        vi.spyOn(labyrinthClearRate, '_fallbackWornPart').mockReturnValue(loadout && saved ? '' : ':worn=x');
        expect(labyrinthClearRate._nextHiddenRoom()?.monsterHrid).toBe(want);
    });

    test('a battle message is what tells it that the fight began, heard with the setting off too', () => {
        vi.spyOn(labyrinthClearRate, 'inLabyrinthFight').mockReturnValue(true);
        const began = vi.spyOn(labyrinthClearRate, 'fightBegan').mockReturnValue(null);
        game.on = false;
        webSocketMock.on.mockClear();
        webSocketMock.off.mockClear();
        labyrinthClearRate.watchFightBegins();
        const [[type, handler]] = webSocketMock.on.mock.calls;
        expect(type).toBe('new_battle');
        const message = {};
        handler(message);
        expect(began).toHaveBeenCalledWith(message);
        labyrinthClearRate.watchFightBegins(false);
        expect(webSocketMock.off).toHaveBeenCalledWith('new_battle', handler);
    });
});
