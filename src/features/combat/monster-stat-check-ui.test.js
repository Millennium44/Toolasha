/** @vitest-environment happy-dom */

/**
 * The stat-check panel's persistence and fight-start snapshot.
 *
 * The history is a labelled corpus — one monster in each distinct buff state —
 * so the restore must key entries exactly as they were recorded. An earlier
 * restore rebuilt only monster|room, which collapsed every effect-state
 * snapshot of one room down to the oldest and then persisted the loss.
 */

import { readFileSync } from 'node:fs';
import { describe, test, expect, beforeEach, vi } from 'vitest';

const stored = vi.hoisted(() => ({ value: null }));
/** Mutable state behind the clear-rate mock, reset per test. */
const clearRate = vi.hoisted(() => ({
    fingerprint: 'fp-now',
    fingerprintCalls: [],
    probeResults: [],
    probeCalls: 0,
    playerProbeCalls: [],
    playerProbeResult: null,
    harnessCalls: [],
    harnessResult: null,
}));
/** Mutable state behind the tick-capture mock, reset per test. */
const tickCapture = vi.hoisted(() => ({ file: { ticks: [] }, started: [] }));
/** What the game says it is doing, for the zone/labyrinth/trial decision. */
const world = vi.hoisted(() => ({
    actionHrid: null,
    header: '',
    trialActive: false,
    trialTier: 0,
    participants: null,
    baseHp: 0,
    gamePayload: {},
    built: [],
}));

// Real subscribe/unsubscribe bookkeeping, unlike a no-op `vi.fn()`, so a test
// can prove a disable+initialize cycle does not accumulate listeners.
const settingListeners = vi.hoisted(() => ({}));
/** Settings the mocked config answers with; anything unset is on. */
const settings = vi.hoisted(() => ({ values: {} }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings.values[key] ?? true,
        onSettingChange: (key, callback) => {
            (settingListeners[key] ??= []).push(callback);
            return () => {
                settingListeners[key] = (settingListeners[key] || []).filter((cb) => cb !== callback);
            };
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'me-id',
        getCurrentCharacterName: () => 'Benny',
        getCurrentActions: () => (world.actionHrid ? [{ actionHrid: world.actionHrid }] : []),
        getInitClientData: () => ({
            actionDetailMap: { '/actions/combat/twilight_zone': { name: 'Twilight Zone' } },
            combatMonsterDetailMap: {
                '/monsters/trial_badger': { combatDetails: { maxHitpoints: world.baseHp } },
            },
        }),
    },
}));
vi.mock('../guild/guild-trial-damage.js', () => ({
    default: {
        get active() {
            return world.trialActive;
        },
        get tier() {
            return world.trialTier;
        },
        get participants() {
            return world.participants;
        },
    },
}));
/** Handlers registered via `webSocketHook.on`, so a test can fire one directly. */
const wsHandlers = vi.hoisted(() => ({}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, fn) => {
            wsHandlers[event] = fn;
        },
        off: (event) => {
            delete wsHandlers[event];
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async () => stored.value,
        tryGet: async () => (stored.unreadable ? null : { found: stored.value != null, value: stored.value }),
        set: async (_k, v) => {
            stored.value = v;
        },
    },
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));
vi.mock('../../utils/panel-minimize.js', () => ({ attachMinimize: () => {} }));
const geometry = vi.hoisted(() => ({ save: vi.fn(), restore: vi.fn(), clear: vi.fn(), clearSize: vi.fn() }));
vi.mock('../../utils/panel-geometry.js', async (importOriginal) => ({
    ...(await importOriginal()),
    saveGeometry: geometry.save,
    restoreGeometry: geometry.restore,
    clearGeometry: geometry.clear,
    clearSize: geometry.clearSize,
}));
vi.mock('../../utils/csv-export.js', () => ({ downloadFile: () => {} }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => world.gamePayload,
}));
vi.mock('../combat-sim/engine/game-data.js', () => ({ setGameData: () => {} }));
vi.mock('../combat-sim/engine/monster.js', () => ({
    default: class {
        combatDetails = {};
        constructor(hrid, tier, roomLevel) {
            world.built.push({ hrid, tier, roomLevel });
        }
        updateCombatDetails() {}
    },
}));
vi.mock('./labyrinth-clear-rate.js', () => ({
    default: {
        inLabyrinthFight: () => /labyrinth/i.test(world.header),
        probeSource: (_hrid, context) => {
            if (context?.trial?.tier) return { source: 'trial', tier: context.trial.tier };
            if (context?.zone?.hrid) {
                return {
                    source: 'zone',
                    zoneHrid: context.zone.hrid,
                    zoneName: 'Twilight Zone',
                    tier: context.zone.tier,
                };
            }
            return { source: 'labyrinth', loadoutName: 'Lab magic' };
        },
        simPlayerDetails: async (...args) => {
            clearRate.playerProbeCalls.push(args);
            return clearRate.playerProbeResult;
        },
        _snapshotContentFingerprint: (options) => {
            clearRate.fingerprintCalls.push(options);
            return clearRate.fingerprint;
        },
        blindBuffProbe: async () => {
            const result = clearRate.probeResults[clearRate.probeCalls] ?? { produced: [], ran: true };
            clearRate.probeCalls++;
            return result;
        },
        uptimeHarness: async (...args) => {
            clearRate.harnessCalls.push(args);
            return clearRate.harnessResult;
        },
    },
}));
vi.mock('./labyrinth-tick-capture.js', () => ({
    captureFile: () => tickCapture.file,
    startCapture: (ctx) => {
        tickCapture.started.push(ctx);
        // Mirrors the real module's shape — the harness now reads .started.
        return { started: tickCapture.startResult !== false };
    },
    // Mirrors the real module's own fallback: the last new_battle tick's own
    // roomLevel, else the capture-wide context's.
    lastFightRoomLevel: (file) => {
        const fights = (file?.ticks || []).filter((t) => t?.type === 'new_battle' && t.roomLevel != null);
        if (fights.length) return fights[fights.length - 1].roomLevel;
        return file?.context?.roomLevel ?? null;
    },
}));

const {
    panel,
    default: monsterStatCheck,
    PANEL_TOP_FRACTION,
    PANEL_MAX_HEIGHT_FRACTION,
    PANEL_HEIGHT_BUDGET,
    PHONE_PANEL_CSS,
    PHONE_TEXT_SCALE,
} = await import('./monster-stat-check-ui.js');

/** A recorded snapshot of one monster/level in one buff state */
function snap(buffs, hp = 100) {
    return {
        hrid: '/monsters/cyclops',
        roomLevel: 206,
        combatBuffMap: buffs,
        combatDetails: { maxHitpoints: hp },
    };
}

beforeEach(() => {
    settings.values = {};
    panel.history = new Map();
    panel.fightStartBuffMap = null;
    panel.displayed = null;
    stored.value = null;
    stored.unreadable = false;
    clearRate.fingerprint = 'fp-now';
    clearRate.fingerprintCalls = [];
    clearRate.probeResults = [];
    clearRate.probeCalls = 0;
    clearRate.playerProbeCalls = [];
    clearRate.playerProbeResult = null;
    world.actionHrid = null;
    world.header = '';
    world.trialActive = false;
    world.trialTier = 0;
    world.participants = null;
    world.baseHp = 0;
    world.gamePayload = {};
    world.built = [];
    panel.playerCheck = null;
    panel.lastPlayerUnit = null;
    panel.foldMode = 'folded';
    clearRate.harnessCalls = [];
    clearRate.harnessResult = null;
    tickCapture.file = { ticks: [] };
    tickCapture.started = [];
    tickCapture.startResult = undefined;
});

describe('restoring the persisted history', () => {
    test('a failed restore does not let the next view replace the stored log, and saving resumes', async () => {
        const old = snap({ '/buff_uniques/precision': { typeHrid: '/buff_types/accuracy', ratioBoost: 0.5 } });
        stored.value = { mode: 'all', entries: [old] };
        stored.unreadable = true;
        await panel._loadPersisted();

        panel.last = snap({});
        panel._record();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(stored.value.entries).toEqual([old]);

        stored.unreadable = false;
        panel._record();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(stored.value.entries).toEqual([old, snap({})]);
    });

    test('Clear while the stored log is still being read again stays cleared', async () => {
        const old = snap({ '/buff_uniques/precision': { typeHrid: '/buff_types/accuracy', ratioBoost: 0.5 } });
        stored.value = { mode: 'all', entries: [old] };
        stored.unreadable = true;
        await panel._loadPersisted();

        stored.unreadable = false;
        panel.last = snap({});
        panel._record();
        panel._clearHistory();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(panel.history.size).toBe(0);
        expect(stored.value.entries).toEqual([]);
    });

    test('a monster clicked before the first read is done does not replace the stored log', async () => {
        const old = snap({ '/buff_uniques/precision': { typeHrid: '/buff_types/accuracy', ratioBoost: 0.5 } });
        stored.value = { mode: 'all', entries: [old] };
        monsterStatCheck.disable();
        monsterStatCheck.initialize();

        panel.last = snap({});
        panel._record();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(stored.value.entries).toEqual([old, snap({})]);
    });

    test('distinct buff states of one monster/level all survive a reload', async () => {
        const bare = snap({});
        const buffed = snap({ '/buff_uniques/fierce_aura': { typeHrid: '/buff_types/damage', ratioBoost: 0.2 } });
        stored.value = { entries: [bare, buffed] };

        await panel._loadPersisted();

        // The old restore keyed both as "cyclops|206" and kept only the first
        expect(panel.history.size).toBe(2);
        expect(panel.history.has(panel._recordKey(bare))).toBe(true);
        expect(panel.history.has(panel._recordKey(buffed))).toBe(true);
    });

    test('a restored entry re-recorded in the same state updates in place', async () => {
        const entry = snap({ '/buff_uniques/precision': { typeHrid: '/buff_types/accuracy', ratioBoost: 0.5 } });
        stored.value = { entries: [entry] };
        await panel._loadPersisted();

        panel.last = snap(entry.combatBuffMap, 120);
        panel._record();

        // Same key — replaced, not duplicated under a second key shape
        expect(panel.history.size).toBe(1);
        expect(panel.history.get(panel._recordKey(entry)).combatDetails.maxHitpoints).toBe(120);
    });

    test('an entry recorded before buff maps existed still restores under a stable key', async () => {
        const legacy = { hrid: '/monsters/cyclops', roomLevel: 206, combatDetails: {} };
        stored.value = { entries: [legacy, snap({})] };

        await panel._loadPersisted();

        // buffSignature(undefined) and buffSignature({}) are both '' — the two
        // collide by design: neither carries an effect state
        expect(panel.history.size).toBe(1);
    });
});

describe('the uptime harness capture gate', () => {
    // _render at the end of the run paths needs the panel built once
    beforeEach(() => panel._ensureBuilt());

    test('a held capture from another build is refused BY NAME, even once it is saved — a Save click is not consent to replace it', async () => {
        panel.displayed = snap({});
        tickCapture.file = {
            ticks: [{}, {}],
            // Saved does not mean safe to overwrite: `savedAt` is stamped at
            // the download click, before the browser's own Save dialog has
            // necessarily done anything, and that dialog can be cancelled.
            savedAt: 111,
            context: { monsterHrid: '/monsters/cyclops', roomLevel: 206, fingerprint: 'fp-old' },
        };

        await panel._runUptimeHarness();

        expect(clearRate.harnessCalls).toHaveLength(0);
        // Refused outright — no fresh capture armed over the held one, saved or not
        expect(tickCapture.started).toHaveLength(0);
        expect(panel.displayed.uptime.armed).toBeUndefined();
        expect(panel.displayed.uptime.error).toContain('saved capture (2 ticks)');
        expect(panel.displayed.uptime.error).toContain('different build');
    });

    test('a zone-context harness compares the worn-kit fingerprint, a labyrinth one the loadout-reduced one', async () => {
        tickCapture.file = { ticks: [] };

        panel.displayed = { ...snap({}), zone: { hrid: '/actions/combat/twilight_zone', tier: 5 } };
        await panel._runUptimeHarness();
        expect(clearRate.fingerprintCalls.at(-1)).toEqual({ wornKit: true });

        panel.displayed = snap({});
        await panel._runUptimeHarness();
        expect(clearRate.fingerprintCalls.at(-1)).toEqual({ wornKit: false });
    });

    test('a wrong-monster capture names the monster, not the build', async () => {
        panel.displayed = snap({});
        tickCapture.file = {
            ticks: [{}],
            savedAt: 111,
            context: { monsterHrid: '/monsters/dryad', roomLevel: 206, fingerprint: 'fp-now' },
        };

        await panel._runUptimeHarness();

        expect(panel.displayed.uptime.error).toContain('different monster');
        expect(panel.displayed.uptime.error).not.toContain('different build');
    });

    test('an unsaved held capture is never silently discarded to arm a mismatched one', async () => {
        panel.displayed = snap({});
        tickCapture.file = {
            ticks: [{}, {}],
            // No savedAt: exactly the shape of the ticks a cancelled Save
            // dialog would otherwise lose (the 1000-tick capture this guard
            // exists for).
            context: { monsterHrid: '/monsters/cyclops', roomLevel: 206, fingerprint: 'fp-old' },
        };

        await panel._runUptimeHarness();

        expect(clearRate.harnessCalls).toHaveLength(0);
        // Refused outright — no fresh capture armed over the unsaved one
        expect(tickCapture.started).toHaveLength(0);
        expect(panel.displayed.uptime.armed).toBeUndefined();
        expect(panel.displayed.uptime.error).toContain('Unsaved capture (2 ticks)');
    });

    test('a held capture that matches on context.roomLevel but not the more recent per-fight level is still named a mismatch', async () => {
        panel.displayed = snap({}); // roomLevel: 206
        tickCapture.file = {
            ticks: [
                { type: 'new_battle', roomLevel: 206 },
                { type: 'new_battle', roomLevel: 242 }, // the capture followed the player into a different room
            ],
            context: { monsterHrid: '/monsters/cyclops', roomLevel: 206, fingerprint: 'fp-now' },
        };

        await panel._runUptimeHarness();

        expect(panel.displayed.uptime.error).toContain('room level');
    });

    test('a legacy capture with no fingerprint still runs, and the section carries the fight counts', async () => {
        panel.displayed = snap({});
        tickCapture.file = { ticks: [{}], context: { monsterHrid: '/monsters/cyclops', roomLevel: 206 } };
        clearRate.harnessResult = {
            comparison: { rows: [] },
            real: { fights: 2, partialFights: 1, captureStartedMidFight: true },
        };

        await panel._runUptimeHarness();

        expect(clearRate.harnessCalls).toHaveLength(1);
        expect(panel.displayed.uptime.fightsLabel).toBe('2 fights (+1 partial excluded) — capture started mid-fight');
    });

    test('nothing held: arms a fresh capture and reports it as armed', async () => {
        panel.displayed = snap({});
        tickCapture.file = { ticks: [] };

        await panel._runUptimeHarness();

        expect(tickCapture.started).toHaveLength(1);
        expect(panel.displayed.uptime.armed).toBe(true);
        expect(panel.displayed.uptime.error).toBeUndefined();
    });

    test('startCapture refusing (autosave recovery still pending) is reported honestly, not as armed', async () => {
        panel.displayed = snap({});
        tickCapture.file = { ticks: [] };
        tickCapture.startResult = false;

        await panel._runUptimeHarness();

        expect(tickCapture.started).toHaveLength(1);
        expect(panel.displayed.uptime.armed).toBeUndefined();
        expect(panel.displayed.uptime.error).toContain('recovered');
    });
});

describe('the blind probe', () => {
    beforeEach(() => panel._ensureBuilt());

    test('runs several probes and unions the produced effects — one quiet run cannot erase an effect', async () => {
        panel.displayed = snap({});
        clearRate.probeResults = [
            {
                ran: true,
                produced: [{ uniqueHrid: '/buff_uniques/toughness', typeHrid: '/buff_types/armor', ratioBoost: 0.4 }],
            },
            {
                ran: true,
                produced: [
                    { uniqueHrid: '/buff_uniques/haste', typeHrid: '/buff_types/attack_speed', ratioBoost: 0.1 },
                ],
            },
            { ran: true, produced: [] },
        ];

        await panel._runBlindSim();

        expect(clearRate.probeCalls).toBe(3);
        const byHrid = Object.fromEntries(panel.displayed.blind.rows.map((r) => [r.uniqueHrid, r.verdict]));
        // The game snapshot is empty, so sim-produced effects grade neutral —
        // not as a defect — and both runs' effects survive the union
        expect(byHrid['/buff_uniques/toughness']).toBe('notInSnapshot');
        expect(byHrid['/buff_uniques/haste']).toBe('notInSnapshot');
    });
});

describe('the fight-start buff snapshot', () => {
    test('your own new_battle entry is kept, a partner’s is not', () => {
        panel.noteBattleStart({
            players: [
                { character: { id: 'friend' }, combatBuffMap: { '/b/theirs': { typeHrid: '/buff_types/damage' } } },
                { character: { id: 'me-id' }, combatBuffMap: { '/b/mine': { typeHrid: '/buff_types/damage' } } },
            ],
        });
        expect(Object.keys(panel.fightStartBuffMap)).toEqual(['/b/mine']);
    });

    test('a payload without a buff map resets the snapshot rather than keeping a stale one', () => {
        panel.fightStartBuffMap = { '/b/old': {} };
        panel.noteBattleStart({ players: [{ character: { id: 'me-id' }, name: 'Benny' }] });
        expect(panel.fightStartBuffMap).toBeNull();
    });
});

describe('teardown forgets the person, not the monsters', () => {
    test('a character switch leaves no live stats, verdict or buff map behind', () => {
        // `disable()` is how a character switch reaches this panel. The monster
        // log is game data and deliberately shared, but these three describe
        // whoever was playing: "Check my build" runs against `lastPlayerUnit`
        // and only asks you to click yourself when it is null, `playerCheck` is
        // the verdict drawn on the panel, and the offense fold subtracts
        // `fightStartBuffMap` from the comparison.
        panel.lastPlayerUnit = { character: { id: 'me-id' }, combatDetails: {} };
        panel.playerCheck = { rows: [{ label: 'Stamina' }] };
        panel.fightStartBuffMap = { '/b/mine': { typeHrid: '/buff_types/damage' } };

        monsterStatCheck.disable();

        expect(panel.lastPlayerUnit).toBeNull();
        expect(panel.playerCheck).toBeNull();
        expect(panel.fightStartBuffMap).toBeNull();
    });
});

describe('disable unregisters the setting-change listener it registered', () => {
    test('a disable+initialize cycle does not accumulate listeners', () => {
        for (const key of Object.keys(settingListeners)) delete settingListeners[key];

        // Every character switch runs disable() then initialize() again
        // (feature-registry.js). If the unregister function onSettingChange
        // hands back is discarded, each cycle leaves one more copy of the
        // same callback on config's per-key list.
        monsterStatCheck.initialize();
        for (let i = 0; i < 3; i++) {
            monsterStatCheck.disable();
            monsterStatCheck.initialize();
        }

        expect(settingListeners.labyrinthMonsterStatCheck).toHaveLength(1);
    });
});

describe('the startup gate', () => {
    test('a switched-off diagnostic attaches nothing at all', () => {
        // It used to read its setting only from the `onSettingChange` at the
        // end of initialize, so it hooked the fight stream on every load and
        // only a live toggle could take it away again.
        monsterStatCheck.disable();
        for (const key of Object.keys(settingListeners)) delete settingListeners[key];
        settings.values.labyrinthMonsterStatCheck = false;

        monsterStatCheck.initialize();

        expect(wsHandlers['battle_unit_fetched']).toBeUndefined();
        expect(wsHandlers['new_battle']).toBeUndefined();
        expect(settingListeners.labyrinthMonsterStatCheck).toBeUndefined();
    });

    test('a switched-on diagnostic hooks the fight stream', () => {
        monsterStatCheck.disable();
        settings.values.labyrinthMonsterStatCheck = true;

        monsterStatCheck.initialize();

        expect(wsHandlers['battle_unit_fetched']).toBeTypeOf('function');
        expect(wsHandlers['new_battle']).toBeTypeOf('function');
    });
});

describe('battle_unit_fetched classification', () => {
    // `battle_unit_fetched` fires with `isPlayer: true` both when you click
    // yourself AND when you click a party member or someone else's profile
    // (combat-summary and combat-drop-luck hit the same confusion this week:
    // 6e2a4da8). The player-build check must key off which character it is,
    // not just that it is a player, or "Check my build" silently compares the
    // sim's build of you against whoever's sheet was clicked last.
    beforeEach(() => {
        monsterStatCheck.initialize();
        panel.lastPlayerUnit = null;
    });

    test('a party member’s own sheet (isPlayer, a different character id) is not remembered as yours', () => {
        wsHandlers['battle_unit_fetched']({
            unit: {
                isPlayer: true,
                character: { id: 'friend-id', name: 'Friend' },
                combatDetails: { maxHitpoints: 999999 },
            },
        });
        expect(panel.lastPlayerUnit).toBeNull();
    });

    test('a guild trial sheet is neither a monster to check nor your build', () => {
        const showFor = vi.spyOn(panel, 'showFor').mockImplementation(() => {});
        wsHandlers['battle_unit_fetched']({
            isGuildBattle: true,
            unit: { hrid: '/monsters/vampire', name: 'Boss', combatDetails: {} },
        });
        wsHandlers['battle_unit_fetched']({
            isGuildBattle: true,
            unit: { isPlayer: true, character: { id: 'me-id', name: 'Benny' }, combatDetails: {} },
        });
        const shown = showFor.mock.calls.length;
        showFor.mockRestore();
        expect(shown).toBe(0);
        expect(panel.lastPlayerUnit).toBeNull();
    });

    test('your own sheet (isPlayer, matching character id) is still remembered for the build check', () => {
        wsHandlers['battle_unit_fetched']({
            unit: {
                isPlayer: true,
                character: { id: 'me-id', name: 'Benny' },
                combatDetails: { maxHitpoints: 1000 },
            },
        });
        expect(panel.lastPlayerUnit?.character?.id).toBe('me-id');
    });

    test('an older/trimmed self-click payload with no character field still passes', () => {
        wsHandlers['battle_unit_fetched']({
            unit: { isPlayer: true, combatDetails: { maxHitpoints: 1000 } },
        });
        expect(panel.lastPlayerUnit).not.toBeNull();
    });
});

describe('where the clicked unit was met', () => {
    beforeEach(() => panel._ensureBuilt());

    /** A fetched unit, minimal but shaped like the real payload. */
    function unit(extra = {}) {
        return {
            hrid: '/monsters/vampire',
            name: 'Vampire',
            difficultyTier: 0,
            combatDetails: { combatStats: { combatStyleHrid: '/combat_styles/smash' } },
            combatBuffMap: {},
            ...extra,
        };
    }

    test('a zone monster in a zone resolves to that zone at its tier', () => {
        world.actionHrid = '/actions/combat/twilight_zone';
        panel.showFor(unit({ difficultyTier: 5 }));

        expect(panel.last.zone).toEqual({ hrid: '/actions/combat/twilight_zone', tier: 5 });
        expect(panel.last.trial).toBeNull();
    });

    test('a labyrinth monster resolves to the labyrinth', () => {
        world.header = 'Labyrinth - Room 206';
        world.actionHrid = '/actions/labyrinth/explore';
        panel.showFor(unit());

        expect(panel.last.zone).toBeNull();
        expect(panel.last.trial).toBeNull();
    });

    test('a low labyrinth room is built at its own level, a zone monster at the same reading is not', () => {
        // Floor-1 rooms are level 28 or 35: the game's defense is the base scaled by 35/100
        world.gamePayload = {
            combatMonsterDetailMap: { '/monsters/vampire': { combatDetails: { defenseLevel: 100 } } },
        };
        const lowRoom = () => unit({ combatDetails: { defenseLevel: 35, combatStats: {} } });
        world.header = 'Labyrinth - Room 35';
        world.actionHrid = '/actions/labyrinth/explore';
        panel.showFor(lowRoom());
        expect(panel.last.roomLevel).toBe(35);
        expect(world.built.every((m) => m.roomLevel === 35)).toBe(true);

        world.built.length = 0;
        world.header = '';
        world.actionHrid = '/actions/combat/twilight_zone';
        panel.showFor(lowRoom());
        expect(panel.last.zone).not.toBeNull();
        expect(panel.last.roomLevel).toBe(0);
        expect(world.built.every((m) => m.roomLevel === 0)).toBe(true);
    });

    test('a tiered unit is never a labyrinth monster, even while the header says Labyrinth', () => {
        // A paused lab run leaves the header naming the labyrinth while a zone
        // fight is what is actually on screen.
        world.header = 'Labyrinth - Room 206';
        world.actionHrid = '/actions/combat/twilight_zone';
        panel.showFor(unit({ difficultyTier: 5 }));

        expect(panel.last.zone).toEqual({ hrid: '/actions/combat/twilight_zone', tier: 5 });
    });

    test('a trial boss resolves to the trial, never to the zone or the lab', () => {
        world.trialActive = true;
        world.trialTier = 8;
        world.header = 'Labyrinth - Room 206';
        world.actionHrid = '/actions/combat/twilight_zone';
        panel.showFor(unit({ hrid: '/monsters/trial_badger', name: 'Trial Badger', difficultyTier: 0 }));

        expect(panel.last.trial).toEqual({ tier: 8 });
        expect(panel.last.zone).toBeNull();
    });

    test('a trial boss with no live tier reads it back out of its combat level', () => {
        // T1 is Lv.100 and each tier is ten levels, so Lv.170 is T8.
        panel.showFor(
            unit({
                hrid: '/monsters/trial_badger',
                name: 'Trial Badger',
                combatDetails: { combatLevel: 170, combatStats: { combatStyleHrid: '/combat_styles/slash' } },
            })
        );

        expect(panel.last.trial).toEqual({ tier: 8 });
    });

    test('the trial health ladder is derived; the rest is left unmodelled', () => {
        world.trialActive = true;
        world.trialTier = 1;
        world.participants = 30;
        world.baseHp = 330000;
        panel.showFor(
            unit({
                hrid: '/monsters/trial_badger',
                name: 'Trial Badger',
                combatDetails: { maxHitpoints: 429000, combatStats: { combatStyleHrid: '/combat_styles/slash' } },
            })
        );

        const rows = panel.last.buffed.groups.flatMap((g) => g.rows);
        // 330,000 × 110/110 × 1.30 = 429,000 — the observed T1 sheet
        expect(rows.find((r) => r.key === 'maxHitpoints').sim).toBeCloseTo(429000, 0);
        expect(rows.find((r) => r.key === 'maxHitpoints').verdict).toBe('match');
        // Nothing else has a tier law, so nothing else is claimed
        expect(rows.find((r) => r.key === 'totalArmor').sim).toBeNull();
        expect(panel.last.hasMismatch).toBe(false);
    });

    test('the blind probe and the uptime harness refuse a trial boss instead of inventing one', async () => {
        world.trialActive = true;
        world.trialTier = 3;
        panel.showFor(unit({ hrid: '/monsters/trial_badger', name: 'Trial Badger' }));

        await panel._runBlindSim();
        await panel._runUptimeHarness();

        expect(clearRate.probeCalls).toBe(0);
        expect(clearRate.harnessCalls).toHaveLength(0);
        expect(panel.displayed.blind.notModelled).toBe(true);
        expect(panel.displayed.uptime.notModelled).toBe(true);
    });
});

describe('the player build check', () => {
    beforeEach(() => panel._ensureBuilt());

    /** Your live sheet mid-fight, with a self-buff up. */
    const YOU = {
        isPlayer: true,
        combatDetails: {
            maxHitpoints: 1000,
            totalArmor: 150,
            smashAccuracyRating: 853,
            combatStats: { combatStyleHrid: '/combat_styles/smash' },
        },
        combatBuffMap: {
            '/buff_uniques/toughness': { typeHrid: '/buff_types/armor', ratioBoost: 0.5 },
            '/buff_uniques/mystery_ward': { typeHrid: '/buff_types/mystery', ratioBoost: 0.9 },
        },
    };

    test('the live buff map is handed to the probe as a per-type fold, and the section names the source', async () => {
        world.actionHrid = '/actions/combat/twilight_zone';
        panel.showFor({
            hrid: '/monsters/vampire',
            name: 'Vampire',
            difficultyTier: 5,
            combatDetails: { combatStats: { combatStyleHrid: '/combat_styles/smash' } },
            combatBuffMap: {},
        });
        panel.noteChar(YOU);
        panel.fightStartBuffMap = {};
        clearRate.playerProbeResult = {
            base: { totalArmor: 100, combatStats: {} },
            buffed: { totalArmor: 150, combatStats: {} },
        };

        await panel._runPlayerCheck();

        const [, , context, foldBuffs] = clearRate.playerProbeCalls[0];
        expect(context).toEqual({ zone: { hrid: '/actions/combat/twilight_zone', tier: 5 } });
        expect(foldBuffs['/buff_uniques/toolasha_fold/armor'].ratioBoost).toBeCloseTo(0.5, 6);
        // The buff the engine has no term for is named, not dropped
        expect(panel.playerCheck.fold.notModelled).toEqual(['mystery ward']);
        expect(panel.playerCheck.fold.folded).toEqual(['toughness']);
        expect(panel.playerCheck.source.source).toBe('zone');
    });

    test('folded compares buffed against buffed; raw keeps the gap visible', async () => {
        world.actionHrid = '/actions/combat/twilight_zone';
        panel.showFor({
            hrid: '/monsters/vampire',
            name: 'Vampire',
            difficultyTier: 5,
            combatDetails: { combatStats: { combatStyleHrid: '/combat_styles/smash' } },
            combatBuffMap: {},
        });
        panel.noteChar(YOU);
        panel.fightStartBuffMap = {};
        clearRate.playerProbeResult = {
            base: { totalArmor: 100, combatStats: {} },
            buffed: { totalArmor: 150, combatStats: {} },
        };

        await panel._runPlayerCheck();

        const armorOf = (view) => view.groups.flatMap((g) => g.rows).find((r) => r.key === 'totalArmor');
        expect(armorOf(panel.playerCheck.folded).sim).toBe(150);
        expect(armorOf(panel.playerCheck.folded).verdict).toBe('match');
        expect(armorOf(panel.playerCheck.raw).sim).toBe(100);
        expect(armorOf(panel.playerCheck.raw).deltaPct).toBeCloseTo(50, 5);

        // The toggle picks which one the panel shows and the text carries
        expect(panel._playerView()).toBe(panel.playerCheck.folded);
        panel._toggleFoldMode();
        expect(panel._playerView()).toBe(panel.playerCheck.raw);
        expect(panel._playerBuildText()).toContain('raw sim build');
    });

    test('the labyrinth source names the loadout', async () => {
        world.header = 'Labyrinth - Room 206';
        panel.displayed = snap({});
        panel.noteChar(YOU);
        clearRate.playerProbeResult = { base: { combatStats: {} }, buffed: { combatStats: {} } };

        await panel._runPlayerCheck();

        expect(clearRate.playerProbeCalls[0][2]).toBeNull();
        expect(panel.playerCheck.source).toEqual({ source: 'labyrinth', loadoutName: 'Lab magic' });
    });
});

describe('the panel fits the viewport it is placed in', () => {
    // The only thing about this panel's placement a test without layout can
    // reach, and the thing that was wrong: `top: 8%` with `max-height: 94vh`
    // asks for 102% of the viewport, so the bottom 2% — the `resize: both`
    // corner handle among it — sat off screen on every device. The shared
    // clamp never corrected it because the panel is centred with a
    // `transform`, and `clampPanelToViewport` refuses transformed elements by
    // design. Nothing else catches this: happy-dom lays out nothing, so the
    // rendered geometry is all zeroes.
    test('the top offset plus the height cap leaves room below', () => {
        expect(PANEL_HEIGHT_BUDGET).toBe(PANEL_TOP_FRACTION + PANEL_MAX_HEIGHT_FRACTION);
        expect(PANEL_HEIGHT_BUDGET).toBeLessThan(1);
    });

    test('the panel is still most of the screen tall', () => {
        // The cap is there to keep a full readout scrollbar-free, so shrinking
        // it to satisfy the check above would trade one bug for another
        expect(PANEL_MAX_HEIGHT_FRACTION).toBeGreaterThan(0.8);
        expect(PANEL_TOP_FRACTION).toBeGreaterThan(0);
    });
});

describe('the panel on a phone', () => {
    const PHONE_STYLE = 'toolasha-monster-stat-check-phone';

    test('every font size scales through the phone variable, so desktop sizes compute as before', () => {
        // A bare rem size would be left at the game's shrunken phone root (7-9 px)
        const source = readFileSync('src/features/combat/monster-stat-check-ui.js', 'utf8');
        const bare = source.match(/font-size:\s*[\d.]+rem/g) || [];
        expect(bare).toEqual([]);
        expect(source).toContain('calc(${headerRow ?');
        expect(source).toContain('var(--msc-scale, 1)');
    });

    test('the sheet sets the scale and the width only inside the phone query, and installs and leaves with the panel', () => {
        panel._ensureBuilt();
        const style = document.getElementById(PHONE_STYLE);
        expect(style.textContent).toBe(PHONE_PANEL_CSS);
        const media = PHONE_PANEL_CSS.indexOf('@media (max-width: 768px)');
        expect(media).toBeGreaterThan(-1);
        expect(PHONE_PANEL_CSS.slice(0, media).trim()).toBe('');
        expect(PHONE_PANEL_CSS).toContain(`--msc-scale: ${PHONE_TEXT_SCALE}`);
        expect(PHONE_TEXT_SCALE).toBeGreaterThan(1.25);
        expect(PHONE_PANEL_CSS).not.toMatch(/zoom|transform/);
        // A second build does not stack a second sheet
        panel._ensureBuilt();
        expect(document.querySelectorAll(`#${PHONE_STYLE}`)).toHaveLength(1);
        monsterStatCheck.disable();
        expect(document.getElementById(PHONE_STYLE)).toBeNull();
    });

    test('the three action buttons carry the spacing class and sit in a section', () => {
        panel._ensureBuilt();
        panel.showFor({
            hrid: '/monsters/vampire',
            name: 'Vampire',
            difficultyTier: 0,
            combatDetails: { combatStats: { combatStyleHrid: '/combat_styles/smash' } },
            combatBuffMap: {},
        });
        const runs = [...panel.body.querySelectorAll('button.msc-run')];
        expect(runs.map((b) => b.textContent)).toEqual(['Run blind sim', 'Run uptime harness', 'Check my build']);
        for (const b of runs) expect(b.parentElement.className).toBe('msc-section');
        // The text carries the scale variable inline
        expect(panel.body.querySelector('button.msc-run').style.cssText).toContain('--msc-scale');
    });
});

describe('the resize grip', () => {
    const grips = () => document.querySelectorAll('#' + panel.container.id + ' .toolasha-resize-grip');

    beforeEach(() => {
        monsterStatCheck.disable();
        geometry.save.mockClear();
        geometry.restore.mockClear();
        geometry.clear.mockClear();
        geometry.clearSize.mockClear();
        panel._ensureBuilt();
    });

    test('the native resize handle is gone and one grip sits on the outer, non-scrolling panel', () => {
        expect(panel.container.style.resize).toBe('');
        expect(grips()).toHaveLength(1);
        expect(grips()[0].parentElement).toBe(panel.container);
        expect(panel.body.contains(grips()[0])).toBe(false);
    });

    test('a pointer drag on the grip saves the new size', () => {
        panel.container.getBoundingClientRect = () => ({ width: 400, height: 300, left: 0, top: 0 });
        const grip = grips()[0];
        grip.dispatchEvent(
            new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10, bubbles: true })
        );
        document.dispatchEvent(
            new PointerEvent('pointermove', { pointerId: 1, clientX: 60, clientY: 40, bubbles: true })
        );
        expect(panel.container.style.width).toBe('450px');
        expect(panel.container.style.height).toBe('330px');
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
        expect(geometry.save).toHaveBeenCalledWith('monsterStatCheck', { width: 400, height: 300 });
    });

    test('building restores the saved size and not the position, which the panel places itself', () => {
        expect(geometry.restore).toHaveBeenCalledWith(
            panel.container,
            'monsterStatCheck',
            { width: 260, height: 140 },
            { position: false }
        );
    });

    test('the reset button puts the width back, drops the pinned height and forgets the saved size', () => {
        panel.container.style.width = '500px';
        panel.container.style.height = '420px';
        panel.container.querySelector('button[title^="Reset size"]').click();
        expect(panel.container.style.width).toBe('340px');
        expect(panel.container.style.height).toBe('');
        expect(geometry.clearSize).toHaveBeenCalledWith('monsterStatCheck');
        expect(geometry.clear).not.toHaveBeenCalled();
    });

    test('the reset button says what it does and is not the abilities panel expand glyph', () => {
        const btn = panel.container.querySelector('button[title="Reset size"]');
        expect(btn.textContent).toBe('↺');
    });

    test('double-clicking the grip resets the size the same way', () => {
        panel.container.style.width = '500px';
        grips()[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        expect(panel.container.style.width).toBe('340px');
        expect(geometry.clearSize).toHaveBeenCalledWith('monsterStatCheck');
    });

    test('the first real move anchors the centered panel to pixels without a jump, and pressing alone does not', () => {
        panel.container.getBoundingClientRect = () => ({ width: 340, height: 300, left: 210, top: 40 });
        grips()[0].dispatchEvent(
            new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10, bubbles: true })
        );
        expect(panel.container.style.transform).not.toBe('none');
        document.dispatchEvent(
            new PointerEvent('pointermove', { pointerId: 1, clientX: 30, clientY: 25, bubbles: true })
        );
        expect(panel.container.style.transform).toBe('none');
        expect(panel.container.style.left).toBe('210px');
        expect(panel.container.style.top).toBe('40px');
        // Start size measured on press plus the delta
        expect(panel.container.style.width).toBe('360px');
        expect(panel.container.style.height).toBe('315px');
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
    });

    test('a tap on the grip anchors nothing and saves nothing', () => {
        panel.container.getBoundingClientRect = () => ({ width: 340, height: 300, left: 210, top: 40 });
        const before = panel.container.style.transform;
        grips()[0].dispatchEvent(
            new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10, bubbles: true })
        );
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
        expect(panel.container.style.transform).toBe(before);
        expect(geometry.save).not.toHaveBeenCalled();
    });

    test('teardown removes the grip and a rebuild does not stack a second', () => {
        monsterStatCheck.disable();
        expect(document.querySelectorAll('.toolasha-resize-grip')).toHaveLength(0);
        panel._ensureBuilt();
        panel._ensureBuilt();
        expect(document.querySelectorAll('.toolasha-resize-grip')).toHaveLength(1);
    });
});
