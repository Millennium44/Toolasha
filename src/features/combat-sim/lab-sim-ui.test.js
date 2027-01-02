/** @vitest-environment happy-dom
 *
 * Where the Lab Sim panel opens, and what its Upgrade tab offers.
 *
 * The panel used to hardcode `top:60px; right:60px` on every build and throw
 * away the result of both its resize grips, so a panel you dragged somewhere
 * useful was back in the top-right corner on the next reload. The first half of
 * this file is about the geometry store now doing that remembering.
 *
 * The second half is about the Upgrade tab, which used to be a single Mode
 * dropdown whose entries were the cross-product of "which kind of upgrade" and
 * "which fights" — with most of the cross missing. It is now a set of
 * checkboxes plus a target scope, and what is worth asserting is that the two
 * controls are actually independent and that a combination the analysis cannot
 * run is visibly unavailable rather than quietly ignored.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';
import { UPGRADE_CARD_CSS } from './upgrade-cards.js';

// The advisor's mirror and base prices go through the shared enhancement input rule; this file is not
// about prices, so nothing is priced
vi.mock('../../utils/enhancement-input-pricing.js', () => {
    const unpriced = { price: null, unpriced: true, estimated: false };
    return {
        priceMirror: () => unpriced,
        priceBase: () => unpriced,
        getCheapestProtectionPrice: () => ({ price: null, itemHrid: null }),
        perAttemptMaterialCost: () => ({ cost: 0, hasCost: false, hasMissingPrices: true }),
    };
});
// Mocked above; a banner test sets the pricing label it reads
import config from '../../core/config.js';
// The real module — never mocked in this file, unlike combat-sim-ui.test.js,
// so a `guild shrine guild-allowed cap` test spies on individual exports
// rather than replacing the whole module.
import combatSimUI from './combat-sim-ui.js';
import * as upgradeAdvisor from './upgrade-advisor.js';
// Real too; the trigger tuning tests spy on its runner
import * as labTriggerOptimizer from './lab-trigger-optimizer.js';
import * as levelFinder from './labyrinth-level-finder.js';
import { summarizeLabTriggerRun } from './lab-trigger-view.js';
// The game's own trigger detail maps, for the condition search's wording
import { TRIAL_GAME_DATA } from './engine/guild-trial-game-data.fixture.js';

const geometry = vi.hoisted(() => ({ saved: null, wasOpen: false, restoreCalls: [], saveCalls: [], openCalls: [] }));
const game = vi.hoisted(() => ({
    /** Arguments of every estimateCombatXpPerHour call */
    xpCalls: [],
    monsters: [],
    /** Monster hrid → room level the skip thresholds resolve to */
    skipLevels: {},
    /** Monster hrid → room level a Recommend run picked out */
    recommendedLevels: {},
    players: [],
    /** What `buildGameDataPayload` reports about the character's house */
    houseRoomDetailMap: {},
    /** The room levels every labyrinth loadout's DTO carries */
    houseRooms: {},
    /** Ability hrid → display name, for the target grid's labels */
    abilityDetailMap: {},
    /** The game's three trigger detail maps, for trigger wording (`{ dependencies, conditions, comparators }`) */
    triggerMaps: null,
    /** Monster hrid → the loadout id the labyrinth has assigned it */
    loadoutByMonster: {},
    /** Loadout id → the name the game shows for it */
    loadoutNames: {},
    skillPick: {},
    /** Loadout id → the abilities that loadout casts */
    loadoutAbilities: {},
    /** buffHrid → level, on every labyrinth loadout's DTO */
    guildShrineLevels: {},
    /** What `getGuildBuffDetailMap` reports */
    guildBuffDetailMap: {},
    /** What `dataManager.characterData.characterInfo` holds */
    characterInfo: null,
    /** The character's equipped labyrinth crates, or null before data loads */
    labyrinth: null,
    /** Fallback crate hrids, mirroring characterData.characterSetting */
    characterSetting: null,
    /** What the Configure editor reports, or null when it has none */
    editedDTOs: null,
    /** Optional delayed/failed live-profile read for run-start lifecycle tests */
    buildPlayers: null,
    /** Who is logged in; a test moves it mid-run to stage a character switch */
    characterId: 'me',
    /** Whether the opt-in "remember upgrade results" setting is on */
    rememberUpgradeResults: false,
    /** Clear rate a skilling room loses per room level; 0 keeps it level-blind */
    levelPenalty: 0,
    /** What `buildGameDataPayload` reports as the game's items */
    itemDetailMap: {},
    /** Loadout id → the equipment that loadout wears */
    loadoutEquipment: {},
}));
const sim = vi.hoisted(() => ({
    cancelled: 0,
    calls: [],
    onCall: null,
}));
/**
 * Every key the panel wrote, so a persisted choice can be asserted on.
 * `pending`: key → an in-flight promise a test controls, for staging a read
 * that resolves after a character switch rather than before it.
 */
const storage = vi.hoisted(() => ({ written: {}, values: {}, pending: {} }));
const rowActions = vi.hoisted(() => ({ wired: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 100,
        getSetting: (key) => {
            if (key === 'ironCow_enabled') return game.ironCow === true;
            return key === 'combatSim_rememberUpgradeResults' ? game.rememberUpgradeResults : false;
        },
        getSettingValue: (_key, fallback) => fallback,
        setSetting: () => {},
        setSettingValue: () => {},
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (key in storage.pending) return storage.pending[key];
            return key in storage.values ? storage.values[key] : fallback;
        },
        // A read that says whether it worked: `storage.unreadable` makes every one fail, as a wedged database does
        tryGet: async (key) => {
            if (storage.unreadable) return null;
            if (key in storage.pending) {
                const value = await storage.pending[key];
                return value == null ? { found: false, value: null } : { found: true, value };
            }
            return key in storage.values ? { found: true, value: storage.values[key] } : { found: false, value: null };
        },
        // One transaction, not through the per-key reads, so a spy on those sees only single reads. A held
        // key holds the batch; the checked batch is all or nothing
        getMany: async (keys) =>
            new Map(
                await Promise.all(
                    keys.map(async (key) => [
                        key,
                        key in storage.pending ? await storage.pending[key] : (storage.values[key] ?? null),
                    ])
                )
            ),
        tryGetMany: async (keys) => {
            if (storage.unreadable) return null;
            return new Map(
                await Promise.all(
                    keys.map(async (key) => {
                        const value = key in storage.pending ? await storage.pending[key] : storage.values[key];
                        return [key, value == null ? { found: false, value: null } : { found: true, value }];
                    })
                )
            );
        },
        set: async (key, value) => {
            storage.written[key] = value;
        },
        delete: async (key) => {
            delete storage.written[key];
            return true;
        },
        // One transaction against the newest value: a write already made, else what is stored
        update: async (key, mutate) => {
            const found = key in storage.written || key in storage.values;
            const current = key in storage.written ? storage.written[key] : storage.values[key];
            const value = mutate(current, found);
            if (value === undefined) return { written: false, value: current };
            storage.written[key] = value;
            return { written: true, value };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            abilityDetailMap: {},
            itemDetailMap: game.itemDetailMap,
            guildShrineDetailMap: game.guildShrineDetailMap,
        }),
        getItemDetails: () => null,
        getSkills: () => [],
        getInventory: () => game.inventory || [],
        // The scoped-storage helpers key on the character; without these the
        // panel's own restore throws before it can read anything back
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        characterItems: [],
        characterEquipment: new Map(),
        get characterData() {
            return {
                characterAbilities: [],
                characterInfo: game.characterInfo,
                labyrinth: game.labyrinth,
                characterSetting: game.characterSetting,
            };
        },
        on: () => {},
        off: () => {},
    },
}));

vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));

// The store itself lives in IndexedDB. What matters here is that the panel asks
// it, and hands it back what a drag or a resize produced — so the mock applies a
// geometry the way the real one does and records what it is told.
vi.mock('../../utils/panel-geometry.js', () => ({
    // Happy-dom lays nothing out, so there is nothing to hold inside the window
    clampPanelToViewport: () => null,
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: async (panel, panelKey, min) => {
        geometry.restoreCalls.push({ panelKey, min });
        const saved = geometry.saved;
        if (!saved || !panel) return;
        if (saved.width) panel.style.width = `${saved.width}px`;
        if (saved.height) panel.style.height = `${saved.height}px`;
        if (saved.left !== undefined) {
            panel.style.left = `${saved.left}px`;
            panel.style.top = `${saved.top}px`;
            panel.style.right = 'auto';
        }
    },
    saveGeometry: async (panelKey, values) => {
        geometry.saveCalls.push({ panelKey, values });
    },
    saveOpenState: async (panelKey, open) => {
        geometry.openCalls.push({ panelKey, open });
    },
    wasOpen: async (panelKey) => (geometry.wasOpen ? panelKey === 'labSimPanel' : false),
    reopenIfLeftOpen: async (panelKey, reopen) => {
        if (geometry.wasOpen) reopen();
    },
    markPanelInteracted: () => {},
}));

vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildGameDataPayload: () => ({
        itemDetailMap: game.itemDetailMap,
        actionDetailMap: { '/actions/combat/fly': {} },
        houseRoomDetailMap: game.houseRoomDetailMap,
        abilityDetailMap: game.abilityDetailMap,
        combatTriggerDependencyDetailMap: game.triggerMaps?.dependencies,
        combatTriggerConditionDetailMap: game.triggerMaps?.conditions,
        combatTriggerComparatorDetailMap: game.triggerMaps?.comparators,
    }),
    buildAllPlayerDTOs: async () =>
        game.buildPlayers ? game.buildPlayers() : { players: game.players, selfHrid: game.players[0]?.hrid },
    getCombatZones: () => [],
    getCommunityBuffs: () => ({}),
    getLabyrinthMonsters: () => game.monsters,
    getGuildBuffDetailMap: () => game.guildBuffDetailMap,
    guildBuffMaxLevel: (detail) => {
        const levels = Object.keys(detail?.levelCosts || {}).map(Number);
        return levels.length ? Math.max(...levels) : 0;
    },
    parseShykaiImport: () => null,
    buildShykaiExportPlayer: () => ({}),
    recomputeLevelGapDebuffs: () => {},
}));

vi.mock('./combat-sim-runner.js', () => ({
    runLabyrinthSimulation: async (params) => {
        sim.calls.push(params);
        sim.onCall?.(sim.calls.length);
        return { labyAttemptCount: 100, encounters: 70, deaths: {}, simulatedTime: 3 * 3600 * 1e9 };
    },
    // The Stop buttons take the preempt-shaped path: they stop the run, not the
    // warm workers behind it
    isSimulationInFlight: () => false,
    cancelActiveSimulations: () => {
        sim.cancelled++;
    },
    cancelSimulation: () => {
        sim.cancelled++;
    },
    getMaxWorkers: () => 2,
}));

vi.mock('./sim-editor.js', () => ({
    SimEditor: class {
        constructor(options) {
            this.options = options;
        }
        isInitialized() {
            return true;
        }
        initEditor() {}
        reset() {}
        getPlayerInfo() {
            return [{ name: 'Tester' }];
        }
        getEditedDTOs() {
            return game.editedDTOs;
        }
        getSelfHrid() {
            return game.players[0]?.hrid ?? null;
        }
    },
}));

// The upgrade-row handoff buttons come from the combat sim panel, which brings
// two module-scope inventory panels with it. This file is about where the lab
// panel opens, so it borrows the vocabulary and none of the furniture.
//
// The stand-in emits a marker button per row rather than nothing, because what
// is worth asserting is that the lab table renders *whatever the shared builder
// hands it* — a button added over there (Save for this, Watch, Market) has to
// turn up here without this file being told about it.
// The score helpers the Combat levels table borrows stay real: what is worth
// asserting there is their arithmetic, not a stand-in for it.
vi.mock('./combat-sim-ui.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        default: {
            applyScoreScale: original.applyScoreScale,
            DEFAULT_LEVEL_SCORE_SCALE: original.DEFAULT_LEVEL_SCORE_SCALE,
            scoreScaleTitle: original.scoreScaleTitle,
            scoreDepthLabel: original.scoreDepthLabel,
            scoreValueColor: original.scoreValueColor,
            formatScore: original.formatScore,
            formatCompactHours: original.formatCompactHours,
            upgradeRowPurchase: () => null,
            upgradeRowActionsHtml: (result) =>
                `<button data-shared-action="${result?.candidate?.description || ''}">buttons</button>`,
            wireUpgradeRowActions: (container) => {
                rowActions.wired.push(container);
            },
        },
    };
});

// A CSV export reaches the browser's download; the text it would save is what
// is worth reading back.
const csv = vi.hoisted(() => ({ saved: [] }));
vi.mock('../../utils/csv-export.js', async (importOriginal) => ({
    ...(await importOriginal()),
    downloadCsv: (filename, text) => {
        csv.saved.push(text);
        return true;
    },
}));

// A labyrinth fight only exists for the panel when a room level resolves and a
// loadout can be built for it, so both live here and the tests choose which
// monsters have one.
//
// The skilling half of the same module is a stand-in of the real arithmetic's
// *shape* rather than its numbers: a buff array in, one metric per buff type
// out, and a clear rate and an XP award that each move with exactly one of them.
// That is enough for the thing worth asserting — that a community buff level
// reaches the room at all, and lands on the metric it belongs to.
vi.mock('../combat/labyrinth-clear-rate.js', () => ({
    // The level finder reads the skip window off this module, and a missing
    // named export makes its search window NaN — which silently searches nothing
    SKIP_THRESHOLD_RANGE: 60,
    default: {
        getCombatExperienceBonus: () => 0,
        combatRoomXpMultiplier: () => 1,
        getLabyrinthCombatBuffs: () => [],
        getCombatSkipRoomLevel: (hrid) => game.skipLevels[hrid] || 0,
        getRecommendedCombatRoomLevel: (hrid) => game.recommendedLevels[hrid] || 0,
        getLabyrinthLoadoutId: (monsterHrid) => game.loadoutByMonster[monsterHrid] ?? null,
        buildLabyrinthPlayerDTO: (loadoutId) => ({
            equipment: JSON.parse(JSON.stringify(game.loadoutEquipment[loadoutId] || {})),
            abilities: (game.loadoutAbilities[loadoutId] || []).map((ability) => ({ ...ability })),
            houseRooms: { ...game.houseRooms },
            guildShrineLevels: { ...game.guildShrineLevels },
        }),
        getPlayerEffectiveCombatLevel: (build) => (build ? 60 : 100),
        estimateCombatXpPerHour: (...args) => {
            game.xpCalls.push(args);
            return 0;
        },
        getTargetRoomLevel: () => 0,
        getSkillingMetricsFromOverrides: (_skillId, _actionTypeHrid, overrides) => {
            const fields = {
                '/buff_types/efficiency': 'efficiencyBonus',
                '/buff_types/action_speed': 'actionSpeedBonus',
                '/buff_types/gathering': 'gatheringBonus',
                '/buff_types/wisdom': 'experienceBonus',
            };
            const metrics = {
                skillLevelBonus: 0,
                efficiencyBonus: 0,
                actionSpeedBonus: 0,
                successBonus: 0,
                doubleProgressBonus: 0,
                gatheringBonus: 0,
                experienceBonus: 0,
            };
            const sources = [
                overrides?.equipmentBuffs,
                overrides?.communityBuffs,
                overrides?.houseBuffs,
                overrides?.crateBuffs,
            ];
            for (const buffs of sources) {
                for (const buff of buffs || []) {
                    const field = fields[buff?.typeHrid];
                    if (field) metrics[field] += (buff.flatBoost || 0) + (buff.ratioBoost || 0);
                }
            }
            return metrics;
        },
        computeSkillingClearWithParams: (metrics, baseLevel, roomLevel) => ({
            clearChance: Math.max(
                0,
                Math.min(1, 0.5 + metrics.efficiencyBonus + metrics.gatheringBonus - roomLevel * game.levelPenalty)
            ),
            xpPerRoom: roomLevel * 50 * (1 + metrics.experienceBonus) * (1 + (metrics.actionExperienceBonus || 0)),
            baseLevel,
            effectiveLevel: baseLevel,
            successChance: 0.8,
            attempts: 10,
        }),
        computeEnhancingClearWithParams: (metrics, baseLevel, roomLevel) => ({
            clearChance: Math.max(0, Math.min(1, 0.5 + metrics.actionSpeedBonus - roomLevel * game.levelPenalty)),
            xpPerRoom: roomLevel * 50 * (1 + metrics.experienceBonus) * (1 + (metrics.actionExperienceBonus || 0)),
            baseLevel,
            effectiveLevel: baseLevel,
            successChance: 0.8,
            attempts: 10,
        }),
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        get: () => null,
        get snapshots() {
            return Object.fromEntries(Object.entries(game.loadoutNames).map(([id, name]) => [id, { id, name }]));
        },
        // Every named loadout, tagged with the action type the Skilling tab
        // filters them by — the shape the loadout table reads
        getAllSnapshots: () =>
            Object.values(game.loadoutNames).map((name) => ({ name, actionTypeHrid: '/action_types/woodcutting' })),
        // The store's own default-first pick for a skill (skill default, else the All Skills default)
        findSnapshotForSkill: (actionType) =>
            game.skillPick[actionType] ? { name: game.skillPick[actionType] } : null,
    },
}));

const { default: bundledLoadoutSnapshotMock } = await import('../combat/loadout-snapshot.js');
const {
    default: ui,
    describeAllFightsPlan,
    describeArchetypes,
    describeInertSkips,
    liveCombatRoomLevel,
    planPurchases,
} = await import('./lab-sim-ui.js');
const { estimateLabUpgradeSims } = await import('./lab-sim-upgrade-modes.js');

/** A pointer event happy-dom will hand to the drag helper's listeners. */
function pointer(type, x, y) {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { clientX: x, clientY: y, button: 0 });
    return event;
}

/**
 * Let the panel's storage-backed restore finish before asserting on it.
 *
 * Generous rather than exact: the restore reads several keys in sequence and
 * each read is two awaits deep (scoped key, then the legacy one), so the number
 * of ticks it takes grows every time a remembered control is added. Eight was
 * enough until the signature-swap key made it nine, and the failure that caused
 * was a restore landing *after* the test body — a control quietly reset to its
 * stored value half way through an assertion.
 */
async function settle() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
}

describe('the Lab Sim panel remembers where it was left', () => {
    beforeEach(() => {
        geometry.saved = null;
        geometry.wasOpen = false;
        geometry.restoreCalls = [];
        geometry.saveCalls = [];
        geometry.openCalls = [];
        game.monsters = [];
        game.skipLevels = {};
    });

    afterEach(() => {
        ui.destroy();
    });

    test('building the panel does not wait on the saved upgrade results, and they draw when they arrive', async () => {
        game.rememberUpgradeResults = true;
        storage.values = {
            'labSimUpgradeResults-fullkit_me': { data: { results: [{}], label: 'Saved run' }, savedAt: 1 },
        };
        const render = vi.spyOn(ui, '_renderUpgradeResults').mockImplementation((data, container) => {
            container.innerHTML = `<table><tr><td>${data.label}</td></tr></table>`;
        });
        vi.useFakeTimers();
        try {
            ui.buildPanel();
            await vi.advanceTimersByTimeAsync(0);
            const container = ui.panel.querySelector('#mwi-labsim-upgrade-results');
            // Feature startup has not finished, so the read has not been made
            expect(container.textContent).not.toContain('Saved run');

            await vi.advanceTimersByTimeAsync(12_000);
            expect(container.textContent).toContain('Saved run');
        } finally {
            vi.useRealTimers();
            render.mockRestore();
            game.rememberUpgradeResults = false;
            storage.values = {};
        }
    });

    test('a panel torn down before the deferred restore runs is not drawn into', async () => {
        game.rememberUpgradeResults = true;
        storage.values = {
            'labSimUpgradeResults-fullkit_me': { data: { results: [{}], label: 'Saved run' }, savedAt: 1 },
        };
        const render = vi.spyOn(ui, '_renderUpgradeResults');
        vi.useFakeTimers();
        try {
            ui.buildPanel();
            ui.destroy();
            await vi.advanceTimersByTimeAsync(12_000);
            expect(render).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
            render.mockRestore();
            game.rememberUpgradeResults = false;
            storage.values = {};
        }
    });

    test('building the panel installs the Upgrade tab phone rules too, without the Combat Sim panel', () => {
        document.getElementById('mwi-sim-upgrade-phone-layout')?.remove();
        ui.buildPanel();
        expect(document.querySelectorAll('#mwi-sim-upgrade-phone-layout')).toHaveLength(1);
        expect(document.getElementById('mwi-sim-upgrade-phone-layout').textContent).toContain('.mwi-utable-wrap');
        // Closing the panel leaves the shared style for the other panel
        ui.destroy();
        expect(document.getElementById('mwi-sim-upgrade-phone-layout')).not.toBeNull();
    });

    test('the panel carries a collapsed Sim settings strip with the Lab-only shorten box, and it opens', () => {
        ui.buildPanel();
        const strip = document.querySelector('#mwi-labsim-perf');
        expect(strip).not.toBeNull();
        expect(strip.querySelector('#mwi-labsim-perf-body').style.display).toBe('none');
        expect(strip.querySelector('#mwi-labsim-perf-shorten')).not.toBeNull();
        expect(strip.querySelector('#mwi-labsim-perf-effective').textContent).toContain('2');
        expect(strip.querySelector('#mwi-labsim-perf-seed')).not.toBeNull();
        expect(strip.querySelector('#mwi-labsim-perf-toggle').textContent).toContain('Sim settings');
        strip.querySelector('#mwi-labsim-perf-toggle').click();
        expect(strip.querySelector('#mwi-labsim-perf-body').style.display).toBe('flex');
    });

    test('with nothing saved it opens at its designed corner', async () => {
        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.style.right).toBe('60px');
        expect(ui.panel.style.top).toBe('60px');
        // The viewport-clamped `min(900px, 96vw)` from the stylesheet still
        // governs the size — nothing has overwritten it with a pixel figure
        expect(ui.panel.style.width).not.toMatch(/px/);
    });

    test('a saved geometry wins over the corner it would otherwise open at', async () => {
        geometry.saved = { left: 120, top: 40, width: 640, height: 480 };

        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.style.left).toBe('120px');
        expect(ui.panel.style.top).toBe('40px');
        expect(ui.panel.style.width).toBe('640px');
        expect(ui.panel.style.height).toBe('480px');
        // Anchoring by the left edge from here on, or a window resize moves it
        expect(ui.panel.style.right).toBe('auto');
    });

    test('it asks the store under its own key, with its own floor size', async () => {
        ui.buildPanel();
        await Promise.resolve();

        expect(geometry.restoreCalls[0]).toMatchObject({
            panelKey: 'labSimPanel',
            min: { width: 400, height: 300 },
        });
    });

    test('dropping it somewhere writes that somewhere down', async () => {
        ui.buildPanel();
        await Promise.resolve();

        const header = ui.panel.firstChild;
        header.dispatchEvent(pointer('pointerdown', 200, 100));
        document.dispatchEvent(pointer('pointermove', 260, 180));
        document.dispatchEvent(pointer('pointerup', 260, 180));

        expect(geometry.saveCalls).toHaveLength(1);
        expect(geometry.saveCalls[0].panelKey).toBe('labSimPanel');
        expect(geometry.saveCalls[0].values).toMatchObject({ left: 60, top: 80 });
    });

    test('a click on the header that never moved is not a move worth saving', async () => {
        ui.buildPanel();
        await Promise.resolve();

        const header = ui.panel.firstChild;
        header.dispatchEvent(pointer('pointerdown', 200, 100));
        document.dispatchEvent(pointer('pointerup', 200, 100));

        expect(geometry.saveCalls).toHaveLength(0);
    });

    test('a panel left closed stays closed on the next load', async () => {
        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.style.display).toBe('none');
    });

    test('a panel left open is built and reopened before anything asks for it', async () => {
        geometry.wasOpen = true;

        ui.reopenWhenReady(() => false);
        await Promise.resolve();
        expect(ui.panel).toBeNull();

        const show = vi.spyOn(ui, 'show');
        ui.reopenWhenReady(() => true);
        await Promise.resolve();
        expect(ui.panel.style.display).toBe('flex');
        // Shown by the build's own restore, once
        expect(show).toHaveBeenCalledTimes(1);
        expect(geometry.openCalls).toEqual([]);
    });

    test('but a panel left open comes back up', async () => {
        // A refresh mid-analysis used to lose the panel entirely, which is what
        // reversed the original "a simulator opens when asked" choice
        geometry.wasOpen = true;

        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.style.display).toBe('flex');
        // Restoring a panel is not itself an opening worth recording
        expect(geometry.openCalls).toEqual([]);
    });

    test('opening and closing it by hand is what gets remembered', async () => {
        ui.buildPanel();
        await Promise.resolve();

        ui.toggle();
        ui.toggle();

        expect(geometry.openCalls).toEqual([
            { panelKey: 'labSimPanel', open: true },
            { panelKey: 'labSimPanel', open: false },
        ]);
    });
});

describe('the Upgrade tab asks two questions instead of one', () => {
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [
            { hrid: '/monsters/gobo_chief', name: 'Gobo Chief' },
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/eye_watcher', name: 'Eye Watcher' },
        ];
        game.skipLevels = { '/monsters/gobo_chief': 110, '/monsters/mimic': 130, '/monsters/eye_watcher': 150 };

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
    });

    afterEach(() => {
        ui.destroy();
    });

    const boxes = () => [...ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')];
    const box = (key) => ui.panel.querySelector(`[data-lab-upgrade-dimension="${key}"]`);
    const scope = () => ui.panel.querySelector('#mwi-labsim-upgrade-scope');

    const setScope = (value) => {
        scope().value = value;
        scope().dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    const check = (key, checked) => {
        box(key).checked = checked;
        box(key).dispatchEvent(new window.Event('change', { bubbles: true }));
    };

    test('the single Mode dropdown is gone, replaced by one checkbox per candidate set', () => {
        expect(ui.panel.querySelector('#mwi-labsim-upgrade-mode')).toBeNull();
        expect(boxes().map((b) => b.getAttribute('data-lab-upgrade-dimension'))).toEqual([
            'equipment',
            'ability_level',
            'ability_swap',
            'ability_order',
            'house',
            'labyrinth_buff',
            'community_buff',
            'combat_level',
            'guild_shrine',
            'talisman',
        ]);
    });

    test('several sets can be checked at once', () => {
        check('ability_level', true);
        check('guild_shrine', true);
        // Token Buffs opens checked, so it is in every selection that has not
        // been asked to leave it out
        expect(ui._getUpgradeDimensions()).toEqual(['equipment', 'ability_level', 'labyrinth_buff', 'guild_shrine']);
    });

    test('the target scope is its own control, with all targets among the options', () => {
        expect([...scope().options].map((o) => o.value)).toEqual(['current', 'all', 'selected']);
        // Opens where the old dropdown opened: the Configure tab's fight
        expect(scope().value).toBe('current');
    });

    test('choosing a subset lists every fight that resolves to a room level', () => {
        setScope('selected');

        const list = ui.panel.querySelector('#mwi-labsim-target-list');
        expect(list.style.display).toBe('flex');
        expect([...list.querySelectorAll('[data-lab-target]')].map((b) => b.getAttribute('data-lab-target'))).toEqual([
            '/monsters/gobo_chief',
            '/monsters/mimic',
            '/monsters/eye_watcher',
        ]);
        expect(list.textContent).toContain('Gobo Chief');
        expect(list.textContent).toContain('L130');
    });

    test('a fight with no resolvable room level is not offered as a target', () => {
        game.skipLevels = { '/monsters/mimic': 130 };
        ui._populateUpgradeTargets();

        const offered = [...ui.panel.querySelectorAll('[data-lab-target]')].map((b) =>
            b.getAttribute('data-lab-target')
        );
        expect(offered).toEqual(['/monsters/mimic']);
    });

    test('the subset picker only shows for the subset scope', () => {
        setScope('all');
        expect(ui.panel.querySelector('#mwi-labsim-target-list').style.display).toBe('none');
        setScope('selected');
        expect(ui.panel.querySelector('#mwi-labsim-target-list').style.display).toBe('flex');
    });

    test('the skip-level rule only appears once the labyrinth fight list is in play', () => {
        const label = ui.panel.querySelector('#mwi-labsim-allfights-useskip-label');
        expect(label.style.display).toBe('none');
        setScope('all');
        expect(label.style.display).toBe('flex');
    });

    test('scope and sets are independent — the old exclusive "— All Fights" modes are gone', () => {
        check('equipment', true);
        check('labyrinth_buff', false);
        check('guild_shrine', true);
        setScope('all');

        const plan = ui._planFromControls();
        expect(plan).toMatchObject({ kind: 'allFights', modes: ['equipment', 'guild_shrine'] });
        expect(plan.monsterHrids).toHaveLength(3);
    });

    test('a subset of the fights runs only those fights', () => {
        setScope('selected');
        const mimic = ui.panel.querySelector('[data-lab-target="/monsters/mimic"]');
        mimic.checked = true;
        mimic.dispatchEvent(new window.Event('change', { bubbles: true }));

        expect(ui._planFromControls()).toMatchObject({ kind: 'allFights', monsterHrids: ['/monsters/mimic'] });
    });

    test('ability swaps are offered across several fights, with no refusal left on the label', () => {
        // They used to be disabled here, on the grounds that a hundred-odd
        // candidates times a labyrinth is thousands of sims. The size is now
        // handled by shortening each sim and saying the count up front.
        setScope('all');

        expect(box('ability_swap').disabled).toBe(false);
        const label = ui.panel.querySelector('[data-lab-mode-label="ability_swap"]');
        expect(label.title).not.toMatch(/single target|one fight at a time/);
        expect(ui.panel.querySelector('[data-lab-mode-chip="ability_swap"]').style.opacity).toBe('1');
    });

    test('and they reach the multi-fight analysis instead of being dropped from the plan', () => {
        check('ability_swap', true);
        check('labyrinth_buff', false);
        setScope('all');

        expect(ui._planFromControls()).toMatchObject({
            kind: 'allFights',
            modes: ['equipment', 'ability_swap'],
            dropped: [],
        });
    });

    test('the Crit Aura switch is gone, superseded by the guide-based aura swaps', () => {
        // It was a hand-built one-off candidate for one ability. Ability Swaps
        // now offers whichever aura the loadout's archetype actually calls for,
        // both sides of the OR, ranked with everything else and priced the same
        expect(ui.panel.querySelector('#mwi-labsim-crit-aura')).toBeNull();
        expect(ui.panel.querySelector('#mwi-labsim-crit-aura-label')).toBeNull();
    });

    test('Aura only sits inside the Ability Swaps chip and hides with it', () => {
        const group = ui.panel.querySelector('[data-lab-mode-options="ability_swap"]');
        expect(ui.panel.querySelector('[data-lab-mode-chip="ability_swap"]').contains(group)).toBe(true);

        check('ability_swap', false);
        expect(group.style.display).toBe('none');
        check('ability_swap', true);
        expect(group.style.display).toBe('inline-flex');
    });

    test('and means nothing while Ability Swaps is unchecked', () => {
        ui.panel.querySelector('#mwi-labsim-swap-aura-only').checked = true;
        check('ability_swap', false);
        expect(ui._getAuraSwapsOnly()).toBe(false);

        check('ability_swap', true);
        expect(ui._getAuraSwapsOnly()).toBe(true);
    });

    test('the choice is written down like its neighbours, box state and all', async () => {
        check('ability_swap', true);
        const signature = ui.panel.querySelector('#mwi-labsim-swap-aura-only');
        signature.checked = true;
        signature.dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();
        expect(storage.written['labSimSwapAuraOnly_me']).toBe(true);

        // Unchecking the set must not save a false over the tick — it would be
        // lost the moment Ability Swaps was checked again
        check('ability_swap', false);
        await settle();
        expect(storage.written['labSimSwapAuraOnly_me']).toBe(true);
    });

    test('the size of a swap run across every fight is said before it starts', () => {
        check('ability_swap', true);
        setScope('all');

        const estimate = estimateLabUpgradeSims(ui._getUpgradeDimensions(), ui._upgradeTargetCount());
        // The count and the fights it covers, before the first simulation and
        // while Stop still costs nothing. Not flagged heavy any more: the build
        // guide narrowed swaps from every style-compatible ability to one
        // archetype's set, which is what took this run under the warning bar
        expect(estimate.heavy).toBe(false);
        expect(estimate.text).toMatch(/about [\d,]+ simulations \(3 fights\)/);
    });

    test('and what the analysis actually planned replaces the estimate', () => {
        const text = describeAllFightsPlan({
            candidates: 284,
            fights: 12,
            sims: 1043,
            requestedHours: 10,
            trialScale: 0.48,
            reduced: true,
        });

        expect(text).toContain('284 upgrades across 12 fights');
        expect(text).toContain('1,043 simulations');
        // Bounded trials, never sampled fights — the sentence has to say which
        expect(text).toContain('48% of the 10h');
        expect(text).toContain('every fight is still simulated');
    });

    test('a run small enough to leave the trials alone does not claim it shortened them', () => {
        const text = describeAllFightsPlan({
            candidates: 30,
            fights: 3,
            sims: 64,
            requestedHours: 10,
            trialScale: 1,
            reduced: false,
        });

        expect(text).toContain('64 simulations');
        expect(text).not.toContain('%');
    });

    test('the finished run says which loadout resolved to which archetype', () => {
        // Pooling merges everything into one table, so without this nothing says
        // which loadouts got the guide's narrow question and which fell back to
        // being offered every ability in the game
        const text = describeArchetypes([
            { loadoutName: 'Fire Lab', archetype: 'fire', label: 'Fire' },
            { loadoutName: 'Wark Lab', archetype: 'wark', label: 'Wark' },
            { loadoutName: 'Old Setup', archetype: null, label: null },
        ]);

        expect(text).toContain('Fire Lab → Fire');
        expect(text).toContain('Wark Lab → Wark');
        expect(text).toContain('Old Setup → no archetype (all abilities offered)');
    });

    test('and says nothing at all when swaps were not part of the run', () => {
        expect(describeArchetypes([])).toBe('');
        expect(describeArchetypes(null)).toBe('');
    });

    test('an archetype with no label still names itself rather than going blank', () => {
        expect(describeArchetypes([{ loadoutName: 'Lab', archetype: 'wark', label: null }])).toContain('Lab → wark');
    });

    test('the per-ability Target Lv rule stays open at every scope', () => {
        // Ability levels are character-wide, so a target means the same thing in every loadout
        const levelType = ui.panel.querySelector('#mwi-labsim-upgrade-level-type');
        check('ability_level', true);
        levelType.value = 'target';

        setScope('all');

        expect(levelType.disabled).toBe(false);
        expect(levelType.value).toBe('target');
    });

    test('the options for a set only show while that set is checked', () => {
        const levelGroup = ui.panel.querySelector('#mwi-labsim-upgrade-level-group');
        expect(levelGroup.style.display).toBe('none');
        check('ability_level', true);
        expect(levelGroup.style.display).toBe('inline-flex');
        check('ability_level', false);
        expect(levelGroup.style.display).toBe('none');
    });

    test('combat levels have their own number box now, and no longer borrow the ability one', () => {
        const levelGroup = ui.panel.querySelector('#mwi-labsim-upgrade-level-group');
        const combatInput = ui.panel.querySelector('#mwi-labsim-combat-level-boost');

        check('combat_level', true);

        expect(levelGroup.style.display).toBe('none');
        expect(combatInput.value).toBe('5');
    });

    test('nothing checked is refused rather than run empty', () => {
        for (const b of boxes()) if (b.checked) check(b.getAttribute('data-lab-upgrade-dimension'), false);
        expect(ui._planFromControls().kind).toBe('none');
    });

    test('house rooms are offered for every scope now, not just the Configure fight', () => {
        for (const value of ['current', 'all', 'selected']) {
            setScope(value);
            expect(box('house').disabled).toBe(false);
            expect(ui.panel.querySelector('[data-lab-mode-chip="house"]').style.opacity).toBe('1');
        }
    });

    test('and a whole-run selection carries them into the analysis rather than dropping them', () => {
        check('equipment', false);
        check('labyrinth_buff', false);
        check('house', true);
        setScope('all');

        expect(ui._planFromControls()).toMatchObject({ kind: 'allFights', modes: ['house'], dropped: [] });
    });

    test('token buffs ride into a whole run beside them, out of the same checkbox row', () => {
        check('equipment', false);
        check('house', true);
        setScope('all');

        expect(ui._planFromControls()).toMatchObject({
            kind: 'allFights',
            modes: ['house', 'labyrinth_buff'],
            dropped: [],
        });
    });

    test('community buffs are the one set a whole run refuses, and the label says why', () => {
        setScope('all');
        expect(box('community_buff').disabled).toBe(true);
        expect(ui.panel.querySelector('[data-lab-mode-label="community_buff"]').title).toMatch(/expected attempts/);
        expect(ui.panel.querySelector('[data-lab-mode-chip="community_buff"]').style.opacity).toBe('0.45');

        // …and the refusal does not follow the set back to the scope where it
        // is offered
        setScope('current');
        expect(box('community_buff').disabled).toBe(false);
        expect(ui.panel.querySelector('[data-lab-mode-label="community_buff"]').title).toMatch(
            /^The server-wide community buffs/
        );
    });
});

/**
 * The one thing about a house room that used to be silently wrong.
 *
 * A room level is not held in a loadout, and the applier both labyrinth
 * analyses build each candidate's character with had no branch for one — so a
 * house candidate was installed as a piece of equipment in a slot named after
 * the room, the simulation ran the *unchanged* character, and the row came back
 * a confident +0.00%. The panel worked around it with a pass of its own, which
 * is why the dimension was Configure-fight only.
 *
 * The branch exists, the workaround is gone, and what is worth asserting is the
 * thing the workaround existed to guarantee: that the raised level reaches the
 * character the simulation is handed — through the shared path, in both scopes.
 * The advisor is deliberately *not* mocked here; only the simulator is.
 */
describe('a house room level reaches the character the simulation is handed', () => {
    const DAIRY = '/house_rooms/dairy_barn';
    const GARDEN = '/house_rooms/garden';

    const houseRoomsSimmed = () => sim.calls.map((call) => call.playerDTOs[0].houseRooms);

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        sim.calls = [];
        game.monsters = [
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/eye_watcher', name: 'Eye Watcher' },
        ];
        game.skipLevels = { '/monsters/mimic': 130, '/monsters/eye_watcher': 150 };
        game.houseRooms = { [DAIRY]: 4, [GARDEN]: 2 };
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: { ...game.houseRooms } }];
        // Two rooms the combat engine reads, so both are candidates
        game.houseRoomDetailMap = {
            [DAIRY]: { name: 'Dairy Barn', actionBuffs: [{ typeHrid: '/buff_types/armor' }] },
            [GARDEN]: { name: 'Garden', actionBuffs: [{ typeHrid: '/buff_types/damage' }] },
            // A skilling-only room, which must never appear
            '/house_rooms/brewery': { name: 'Brewery', actionBuffs: [{ typeHrid: '/buff_types/efficiency' }] },
        };

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        // After the restore rather than before it, or the restore's own default
        // lands last. This suite is about the room, not the level it is fought at.
        await ui._restoreUpgradeSelection();
        ui.panel.querySelector('#mwi-labsim-level-source').value = 'configure';
    });

    afterEach(() => {
        game.houseRooms = {};
        game.houseRoomDetailMap = {};
        game.players = [];
        game.buildPlayers = null;
        game.characterId = 'me';
        ui.destroy();
    });

    const checkOnlyHouse = () => {
        for (const b of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            b.checked = b.getAttribute('data-lab-upgrade-dimension') === 'house';
            b.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
    };

    test('the Configure fight sims each room one level up, and nothing else moved', async () => {
        checkOnlyHouse();

        await ui._onUpgradeAnalyze();

        // A baseline plus one run per combat-relevant room
        expect(sim.calls).toHaveLength(3);
        expect(houseRoomsSimmed()[0]).toEqual({ [DAIRY]: 4, [GARDEN]: 2 });
        expect(houseRoomsSimmed()).toContainEqual({ [DAIRY]: 5, [GARDEN]: 2 });
        expect(houseRoomsSimmed()).toContainEqual({ [DAIRY]: 4, [GARDEN]: 3 });
        // The Brewery buffs a skill, not a fight
        expect(JSON.stringify(houseRoomsSimmed())).not.toContain('brewery');
    });

    test('a second click landing before the editor resolves does not start a concurrent run', async () => {
        // Regression: the Run button is not hidden until after `await
        // buildAllPlayerDTOs()` resolves (reached here because game.editedDTOs
        // is unset), so a second call landing in that window used to start a
        // fully independent second analysis — sharing _upgradeAborted with the
        // first and racing it to write resultsEl/saveUpgradeResults.
        checkOnlyHouse();

        const first = ui._onUpgradeAnalyze();
        const second = ui._onUpgradeAnalyze();
        await Promise.all([first, second]);

        // One baseline plus one run per combat-relevant room — not doubled
        expect(sim.calls).toHaveLength(3);
    });

    test('an analysis does not start after the character changes while its profile loads', async () => {
        checkOnlyHouse();
        let releaseProfile;
        game.buildPlayers = () =>
            new Promise((resolve) => {
                releaseProfile = resolve;
            });

        const analysis = ui._onUpgradeAnalyze();
        game.characterId = 'alt';
        releaseProfile({ players: game.players, selfHrid: 'p1' });
        await analysis;

        expect(sim.calls).toHaveLength(0);
        expect(ui._upgradeRunning).toBe(false);
        game.characterId = 'me';
        game.buildPlayers = null;
    });

    test('a failed profile read releases the upgrade-analysis latch', async () => {
        checkOnlyHouse();
        game.buildPlayers = async () => {
            throw new Error('profile unavailable');
        };

        await ui._onUpgradeAnalyze();

        expect(ui._upgradeRunning).toBe(false);
        // Nothing ran, so a remembered result may still be drawn
        expect(ui._upgradeRunStarted).toBe(false);
        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toContain('profile unavailable');
        game.buildPlayers = null;
    });

    test('Stop terminates the workers, not just the loop between sims', () => {
        // The analysis polls its abort flag BETWEEN simulations, so setting the
        // flag alone ends nothing already running. With Uncapped ticked the
        // in-flight sim has a million-hour budget and no trial cap, so Stop
        // appeared dead: it had been honoured, and was waiting on a sim that was
        // never going to finish. The Single Sim and Skilling Stop buttons have
        // always terminated the running workers; this one did not.
        sim.cancelled = 0;

        ui.panel.querySelector('#mwi-labsim-upgrade-stop').dispatchEvent(new Event('click'));

        expect(ui._upgradeAborted).toBe(true);
        expect(sim.cancelled, 'Stop must terminate the running workers').toBe(1);
    });

    test('an analysis finishing after a character switch does not overwrite the arriving character’s remembered run', async () => {
        // The analysis runs for minutes. The remembered set is per character
        // and has no undo, so a run filed under whoever arrived mid-analysis
        // deletes the analysis they were keeping.
        game.rememberUpgradeResults = true;
        checkOnlyHouse();
        sim.onCall = (n) => {
            if (n === 1) game.characterId = 'alt';
        };
        try {
            await ui._onUpgradeAnalyze();
        } finally {
            sim.onCall = null;
            game.characterId = 'me';
            game.rememberUpgradeResults = false;
        }

        expect(storage.written['labSimUpgradeResults-fullkit_alt']).toBeUndefined();
    });

    test('an analysis torn down mid-run leaves the guard of the run started since alone', async () => {
        // A teardown bumps the run token and the rebuilt panel's next run takes the guard; the departing
        // run's ending used to clear it unconditionally, letting a third press start a concurrent run
        checkOnlyHouse();
        sim.onCall = (n) => {
            if (n === 1) {
                ui._runStartToken++;
                ui._upgradeRunning = true;
            }
        };
        try {
            await ui._onUpgradeAnalyze();
            expect(ui._upgradeRunning).toBe(true);
        } finally {
            sim.onCall = null;
            ui._upgradeRunning = false;
        }
    });

    test('an analysis torn down mid-run for the same character neither draws nor remembers its result', async () => {
        // The feature turned off and on (or the panel rebuilt) for the same character: the character check
        // alone passed, so the aborted run's rows were saved over the remembered set
        game.rememberUpgradeResults = true;
        checkOnlyHouse();
        sim.onCall = (n) => {
            if (n === 1) ui._runStartToken++;
        };
        try {
            await ui._onUpgradeAnalyze();
        } finally {
            sim.onCall = null;
            game.rememberUpgradeResults = false;
        }

        expect(storage.written['labSimUpgradeResults-fullkit_me']).toBeUndefined();
        expect(ui.panel.querySelector('#mwi-labsim-upgrade-results').querySelector('table')).toBeNull();
    });

    test('an all-fights analysis torn down mid-run draws nothing and leaves the newer run’s guard alone', async () => {
        checkOnlyHouse();
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        scope.value = 'all';
        scope.dispatchEvent(new window.Event('change', { bubbles: true }));
        sim.onCall = (n) => {
            if (n === 1) {
                ui._runStartToken++;
                ui._upgradeRunning = true;
            }
        };
        try {
            await ui._onUpgradeAnalyze();
            expect(ui._upgradeRunning).toBe(true);
            expect(ui._allFightsResult ?? null).toBeNull();
        } finally {
            sim.onCall = null;
            ui._upgradeRunning = false;
        }
    });

    test('a press with nothing to run does not stop a remembered result from being drawn', async () => {
        for (const b of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            b.checked = false;
            b.dispatchEvent(new window.Event('change', { bubbles: true }));
        }

        await ui._onUpgradeAnalyze();

        expect(ui._upgradeRunning).toBe(false);
        expect(ui._upgradeRunStarted).toBe(false);
    });

    test('an analysis that stays on one character still remembers its run', async () => {
        // The other half of the guard: it must refuse the switch and nothing else
        game.rememberUpgradeResults = true;
        checkOnlyHouse();
        try {
            await ui._onUpgradeAnalyze();
        } finally {
            game.rememberUpgradeResults = false;
        }

        expect(storage.written['labSimUpgradeResults-fullkit_me']).toBeTruthy();
    });

    test('the panel’s own character is never the one that gets the level', async () => {
        checkOnlyHouse();

        await ui._onUpgradeAnalyze();

        expect(game.players[0].houseRooms).toEqual({ [DAIRY]: 4, [GARDEN]: 2 });
    });

    test('across every fight the same room level is installed into each of them', async () => {
        checkOnlyHouse();
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        scope.value = 'all';
        scope.dispatchEvent(new window.Event('change', { bubbles: true }));

        await ui._onUpgradeAnalyze();

        // Two fights' baselines, then each room against each fight — a room
        // level is the character's, so every fight is one it reaches
        const raised = houseRoomsSimmed().filter((rooms) => rooms[DAIRY] === 5);
        expect(raised).toHaveLength(2);
        const levels = sim.calls.filter((call) => call.playerDTOs[0].houseRooms[DAIRY] === 5).map((c) => c.roomLevel);
        expect(levels.sort()).toEqual([130, 150]);
    });

    test('a skilling room stays out even when it carries the global buffs every room grants', async () => {
        // The real game gives every room a global wisdom and rare-find buff, and
        // both are buff types the combat engine reads — which is how the ten
        // skilling rooms ended up in a table that ranks nothing but win rate
        game.houseRoomDetailMap['/house_rooms/brewery'] = {
            name: 'Brewery',
            globalBuffs: [{ typeHrid: '/buff_types/wisdom' }, { typeHrid: '/buff_types/rare_find' }],
            actionBuffs: [{ typeHrid: '/buff_types/efficiency' }],
        };
        checkOnlyHouse();

        await ui._onUpgradeAnalyze();

        expect(JSON.stringify(houseRoomsSimmed())).not.toContain('brewery');
    });

    test('the Lv box buys several levels in one row instead of stepping one at a time', async () => {
        checkOnlyHouse();
        ui.panel.querySelector('#mwi-labsim-house-target-level').value = '7';

        await ui._onUpgradeAnalyze();

        expect(houseRoomsSimmed()).toContainEqual({ [DAIRY]: 7, [GARDEN]: 2 });
        expect(houseRoomsSimmed()).toContainEqual({ [DAIRY]: 4, [GARDEN]: 7 });
    });

    test('and the per-room Targets grid only offers the rooms this table can rank', () => {
        game.houseRoomDetailMap['/house_rooms/brewery'] = {
            name: 'Brewery',
            globalBuffs: [{ typeHrid: '/buff_types/wisdom' }],
        };
        ui._buildLabHouseTargets();

        const offered = [...ui.panel.querySelectorAll('[data-lab-house-target]')].map(
            (input) => input.dataset.labHouseTarget
        );
        expect(offered.sort()).toEqual([DAIRY, GARDEN]);
    });

    test('a house with every combat room maxed says so rather than reading as no upgrades', async () => {
        game.houseRooms = { [DAIRY]: 8, [GARDEN]: 8 };
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: { ...game.houseRooms } }];
        checkOnlyHouse();

        await ui._onUpgradeAnalyze();

        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toMatch(
            /all 2 combat house rooms are already maxed/
        );
    });
});

/**
 * Which level the Configure fight is analysed at.
 *
 * It used to be the Configure tab's Level box and nothing else, which meant the
 * most-used analysis in the panel ran at 100 — the number the box opens on, and
 * the one number in it that carries no intent. The source is now a choice with
 * the level it comes to shown beside it.
 */
describe('the Configure fight is analysed at a level that was chosen', () => {
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        sim.calls = [];
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = { '/monsters/mimic': 130 };
        game.recommendedLevels = {};
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: {} }];
        game.houseRoomDetailMap = {};

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        await ui._restoreUpgradeSelection();
        ui._maxLevelByMonster = {};
        storage.written = {};
    });

    afterEach(() => {
        game.recommendedLevels = {};
        game.players = [];
        ui._maxLevelByMonster = {};
        ui.destroy();
    });

    const source = () => ui.panel.querySelector('#mwi-labsim-level-source');
    const setSource = (value) => {
        source().value = value;
        source().dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    const setScope = (value) => {
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        scope.value = value;
        scope.dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    const readout = () => ui.panel.querySelector('#mwi-labsim-level-source-resolved').textContent;

    test('a switch mid-save does not split one selection across two characters', async () => {
        // Each key used to be resolved after the previous write's await, and a
        // non-immediate `storage.set` resolves only when its debounce fires —
        // long enough for a switch to land between two of them and leave the
        // arriving character holding half of the departing character's
        // selection, a combination neither of them ever chose.
        setScope('all');
        storage.written = {};
        // Read and found absent, so every key of the group is written and each one's owner shows
        ui._storedValues.clear();
        for (const base of [
            'labSimUpgradeDimensions',
            'labSimUpgradeScope',
            'labSimUpgradeLevelSource',
            'labSimSwapAuraOnly',
            'labSimShrineCapToGuild',
            'labSimUpgradeRoomLevels',
            'labSimUpgradeTargetFloor',
        ]) {
            ui._storedValues.markAbsent(`${base}_me`);
        }
        const saving = ui._saveUpgradeSelection();
        game.characterId = 'alt';
        try {
            await saving;
        } finally {
            game.characterId = 'me';
        }

        expect(Object.keys(storage.written).sort()).toEqual([
            'labSimShrineCapToGuild_me',
            'labSimSwapAuraOnly_me',
            'labSimUpgradeDimensions_me',
            'labSimUpgradeLevelSource_me',
            'labSimUpgradeRoomLevels_me',
            'labSimUpgradeScope_me',
            'labSimUpgradeTargetFloor_me',
        ]);
    });

    test('a pulled key of the selection is not written back by the next change to another one', async () => {
        // A sync pull lands a new scope; the hook has not redrawn the controls yet
        storage.values = { labSimUpgradeScope_me: { mode: 'selected', monsters: [] } };
        try {
            const roomLevels = ui.panel.querySelector('#mwi-labsim-upgrade-room-levels');
            roomLevels.checked = !roomLevels.checked;
            roomLevels.dispatchEvent(new window.Event('change', { bubbles: true }));
            await settle();

            expect(Object.keys(storage.written)).toEqual(['labSimUpgradeRoomLevels_me']);

            // ...and the pull hook then puts the pulled scope on screen
            await ui._adoptPulledSettings({ settings: ['labSimUpgradeScope_me'] });
            expect(ui.panel.querySelector('#mwi-labsim-upgrade-scope').value).toBe('selected');
            expect(storage.written.labSimUpgradeScope_me).toBeUndefined();
        } finally {
            storage.values = {};
        }
    });

    test('a key of the selection whose write failed is written again by the next save', async () => {
        const storageModule = (await import('../../core/storage.js')).default;
        const set = vi.spyOn(storageModule, 'set').mockResolvedValueOnce(false);
        try {
            const roomLevels = ui.panel.querySelector('#mwi-labsim-upgrade-room-levels');
            roomLevels.checked = !roomLevels.checked;
            await ui._saveUpgradeSelection();
            await ui._saveUpgradeSelection();

            const writes = set.mock.calls.filter(([key]) => key === 'labSimUpgradeRoomLevels_me');
            expect(writes).toHaveLength(2);
        } finally {
            set.mockRestore();
        }
    });

    test('the restore notes what it read, not what the controls are asked for afterwards', async () => {
        storage.values = { labSimUpgradeTargetFloor_me: 12 };
        const values = vi.spyOn(ui, '_upgradeSelectionValues').mockReturnValue({ labSimUpgradeTargetFloor: 999 });
        try {
            await ui._restoreUpgradeSelection();
            expect(ui._storedValues.differs('labSimUpgradeTargetFloor_me', 12)).toBe(false);
        } finally {
            values.mockRestore();
            storage.values = {};
        }
    });

    test('a pulled remembered result is not drawn into a running analysis, or once one has run', async () => {
        const restore = vi.spyOn(ui, '_restoreUpgradeResults').mockResolvedValue(undefined);
        const pulled = { combatExport: ['labSimUpgradeResults-fullkit_me'] };
        try {
            ui._upgradeRunning = true;
            await ui._adoptPulledSettings(pulled);
            ui._upgradeRunning = false;
            ui._upgradeRunStarted = true;
            await ui._adoptPulledSettings(pulled);
            expect(restore).not.toHaveBeenCalled();

            ui._upgradeRunStarted = false;
            await ui._adoptPulledSettings(pulled);
            expect(restore).toHaveBeenCalledTimes(1);
        } finally {
            ui._upgradeRunning = false;
            ui._upgradeRunStarted = false;
            restore.mockRestore();
        }
    });

    test('a pulled remembered set replaces a restored table, a pulled clear empties it, a run’s table stays', async () => {
        game.rememberUpgradeResults = true;
        // The table itself is not what is under test: each set draws as its label
        const render = vi.spyOn(ui, '_renderUpgradeResults').mockImplementation((data, container) => {
            container.innerHTML = `<table><tr><td>${data.label}</td></tr></table>`;
        });
        const remembered = (label, savedAt) => ({ data: { results: [{}], label }, savedAt });
        const pulled = { combatExport: ['labSimUpgradeResults-fullkit_me'] };
        const container = () => ui.panel.querySelector('#mwi-labsim-upgrade-results');
        try {
            container().innerHTML = '';
            storage.values = { 'labSimUpgradeResults-fullkit_me': remembered('Old remembered', 1) };
            await ui._restoreUpgradeResults();
            expect(container().textContent).toContain('Old remembered');

            storage.values = { 'labSimUpgradeResults-fullkit_me': remembered('Pulled newer', 2) };
            await ui._adoptPulledSettings(pulled);
            expect(container().textContent).toContain('Pulled newer');

            storage.values = { 'labSimUpgradeResults-fullkit_me': { savedAt: 3, cleared: true } };
            await ui._adoptPulledSettings(pulled);
            expect(container().querySelector('table')).toBeNull();

            // A table this panel's own analysis drew is never replaced
            container().innerHTML = '<table><tr><td>My own run</td></tr></table>';
            ui._upgradeRunStarted = true;
            storage.values = { 'labSimUpgradeResults-fullkit_me': remembered('Pulled again', 4) };
            await ui._adoptPulledSettings(pulled);
            expect(container().textContent).toContain('My own run');
        } finally {
            game.rememberUpgradeResults = false;
            ui._upgradeRunStarted = false;
            storage.values = {};
            render.mockRestore();
        }
    });

    test('a pull of another character’s selection leaves the controls alone', async () => {
        storage.values = { labSimUpgradeScope_alt: { mode: 'selected', monsters: [] } };
        try {
            const before = ui.panel.querySelector('#mwi-labsim-upgrade-scope').value;
            await ui._adoptPulledSettings({ settings: ['labSimUpgradeScope_alt'] });
            expect(ui.panel.querySelector('#mwi-labsim-upgrade-scope').value).toBe(before);
        } finally {
            storage.values = {};
        }
    });

    test('a switch mid-restore puts neither character’s selection on the controls', async () => {
        // The arriving character's own restore fills a rebuilt panel; the departing one's must not land on it
        setScope('current');
        setSource('sim_max');
        storage.values = {
            labSimUpgradeScope_me: { mode: 'all', monsters: [] },
            labSimUpgradeLevelSource_me: 'skip',
            labSimUpgradeScope_alt: { mode: 'current', monsters: [] },
            labSimUpgradeLevelSource_alt: 'configure',
        };
        try {
            const restoring = ui._restoreUpgradeSelection();
            game.characterId = 'alt';
            await restoring;
        } finally {
            game.characterId = 'me';
            storage.values = {};
        }

        expect(ui.panel.querySelector('#mwi-labsim-upgrade-scope').value).toBe('current');
        expect(source().value).toBe('sim_max');
        expect(ui._storedValues.differs('labSimUpgradeScope_me', { mode: 'all', monsters: [] })).toBe(true);
    });

    test('the choice sits beside Targets, with all three levels a fight has', () => {
        expect([...source().options].map((o) => o.value)).toEqual(['sim_max', 'skip', 'configure']);
        expect(source().closest('#mwi-labsim-upgrade-scope')).toBeNull();
        expect(ui.panel.querySelector('#mwi-labsim-upgrade-scope').parentElement).toBe(
            source().closest('label').parentElement
        );
    });

    test('and only for the scope it means anything to', () => {
        const label = ui.panel.querySelector('#mwi-labsim-level-source-label');
        expect(label.style.display).toBe('inline-flex');
        setScope('all');
        expect(label.style.display).toBe('none');
        setScope('current');
        expect(label.style.display).toBe('inline-flex');
    });

    test('a Level box left on its default means Sim max — nobody asked for 100', async () => {
        await ui._restoreUpgradeSelection();
        expect(source().value).toBe('sim_max');
    });

    test('a Level box that was typed into means the number that was typed', async () => {
        ui.panel.querySelector('#mwi-labsim-level').value = '232';
        await ui._restoreUpgradeSelection();
        expect(source().value).toBe('configure');
    });

    test('the resolved level is on screen before Analyze is pressed', () => {
        setSource('skip');
        expect(readout()).toBe('= L130');
        expect(ui.panel.querySelector('#mwi-labsim-level-source-resolved').title).toContain('Skip level (L130)');
    });

    test('a sim max nothing has searched for yet says so rather than a number', () => {
        setSource('sim_max');
        expect(readout()).toMatch(/not simmed yet/);
    });

    test('and reads as a level once a Find Max has produced one', () => {
        ui._maxLevelByMonster['/monsters/mimic'] = 232;
        setSource('sim_max');
        expect(readout()).toBe('= L232');
    });

    test('a Recommend result wins over the threshold currently configured', () => {
        game.recommendedLevels['/monsters/mimic'] = 141;
        setSource('skip');
        expect(readout()).toBe('= L141');
    });

    test('the analysis actually runs at the level the source resolved to', async () => {
        ui.panel.querySelector('#mwi-labsim-level').value = '100';
        setSource('skip');

        await ui._onUpgradeAnalyze();

        expect(sim.calls.length).toBeGreaterThan(0);
        for (const call of sim.calls) expect(call.roomLevel).toBe(130);
    });

    test('a cached sim max is used without searching for it again', async () => {
        ui._maxLevelByMonster['/monsters/mimic'] = 232;
        setSource('sim_max');

        await ui._onUpgradeAnalyze();

        for (const call of sim.calls) expect(call.roomLevel).toBe(232);
    });

    test('a Find Max that clears nothing drops the earlier sim max instead of keeping it', async () => {
        ui._maxLevelByMonster['/monsters/mimic'] = 145;
        ui._labyFindMaxMode = true;
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        const find = vi.spyOn(levelFinder, 'findMaxLabyrinthLevel').mockResolvedValue({
            cleared: false,
            maxLevel: 0,
            threshold: 0.9,
            minLevel: 20,
            maxSearched: 200,
        });
        try {
            await ui._onSimulate();
            expect(find).toHaveBeenCalledTimes(1);
            expect(ui._maxLevelByMonster['/monsters/mimic']).toBeUndefined();
        } finally {
            find.mockRestore();
            ui._labyFindMaxMode = false;
        }
    });

    test('an import made while your Find Max runs does not take its result over', async () => {
        ui._labyFindMaxMode = true;
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        let finish;
        const find = vi
            .spyOn(levelFinder, 'findMaxLabyrinthLevel')
            .mockReturnValue(new Promise((resolve) => (finish = resolve)));
        const { onLabyrinthImport } = ui._editor.options;
        try {
            const searching = ui._onSimulate();
            await vi.waitFor(() => expect(find).toHaveBeenCalled());
            onLabyrinthImport({ levels: { labyrinthCombatDamageLevel: 9 }, crates: ['/items/expert_tea_crate'] });
            finish({ cleared: true, maxLevel: 80, winRate: 0.9, threshold: 0.9, steps: 3, maxSearched: 200 });
            await searching;
            // 80 - 100 + 1, from your combat level and not the import's 60
            expect(ui.panel.querySelector('#mwi-labsim-results').textContent).toContain('Recommended skip: -19');
            expect(ui._maxLevelFor('/monsters/mimic')).toBe(0);
        } finally {
            onLabyrinthImport(null);
            find.mockRestore();
            ui._labyFindMaxMode = false;
        }
    });

    test('editing the build forgets the Find Max levels searched for the old one', () => {
        game.editedDTOs = { p1: { abilities: [{ level: 1 }] } };
        ui._editorEditSig = null;
        ui._checkEditorEdited();
        ui._maxLevelByMonster['/monsters/mimic'] = 145;
        game.editedDTOs = { p1: { abilities: [{ level: 2 }] } };
        expect(ui._checkEditorEdited()).toBe(true);
        expect(ui._maxLevelByMonster).toEqual({});
        game.editedDTOs = null;
    });

    test('editing the editor keeps Find Max levels when the scope is saved loadouts', () => {
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        const before = scope.value;
        scope.value = 'all';
        try {
            game.editedDTOs = { p1: { abilities: [{ level: 1 }] } };
            ui._editorEditSig = null;
            ui._checkEditorEdited();
            ui._maxLevelByMonster['/monsters/mimic'] = 145;
            game.editedDTOs = { p1: { abilities: [{ level: 2 }] } };
            expect(ui._checkEditorEdited()).toBe(true);
            expect(ui._maxLevelByMonster['/monsters/mimic']).toBe(145);
        } finally {
            scope.value = before;
            game.editedDTOs = null;
        }
    });

    test('a Find Max level searched for one build is not used after the editor changed under another scope', () => {
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        const before = scope.value;
        try {
            game.editedDTOs = { p1: { abilities: [{ level: 1 }] } };
            ui._editorEditSig = null;
            ui._checkEditorEdited();
            ui._storeMaxLevel('/monsters/mimic', 145);
            expect(ui._maxLevelFor('/monsters/mimic')).toBe(145);

            scope.value = 'all';
            game.editedDTOs = { p1: { abilities: [{ level: 2 }] } };
            ui._checkEditorEdited();
            // Saved-loadout scope keeps what it searched
            expect(ui._maxLevelFor('/monsters/mimic')).toBe(145);

            scope.value = 'current';
            expect(ui._maxLevelFor('/monsters/mimic')).toBe(0);
            expect(ui._resolveTargetLevel('/monsters/mimic').level).not.toBe(145);
        } finally {
            scope.value = before;
            game.editedDTOs = null;
        }
    });

    test('Find Max recommends a negative skip when the cleared room is below the combat level', () => {
        // The mocked effective combat level is 100: 80 - 100 + 1
        ui._displayFindMaxResults(
            { cleared: true, maxLevel: 80, winRate: 0.9, threshold: 0.9, steps: 3, minLevel: 20, maxSearched: 200 },
            '/monsters/mimic',
            Date.now()
        );
        expect(ui.panel.querySelector('#mwi-labsim-results').textContent).toContain('Recommended skip: -19');
    });

    test('Find Max quotes XP/hr for the crates and build it simmed with', () => {
        game.xpCalls.length = 0;
        ui._displayFindMaxResults(
            {
                cleared: true,
                maxLevel: 145,
                winRate: 0.9,
                avgFightSeconds: 30,
                threshold: 0.9,
                steps: 3,
                minLevel: 20,
                maxSearched: 200,
            },
            '/monsters/mimic',
            Date.now(),
            ['/items/wisdom_crate'],
            7,
            { hrid: 'searched' }
        );
        expect(game.xpCalls.at(-1)[3]).toEqual(['/items/wisdom_crate']);
        expect(game.xpCalls.at(-1)[4]).toBe(7);
        expect(game.xpCalls.at(-1)[5]).toEqual({ hrid: 'searched' });
    });

    test('and the Configure box is still exactly what Configure value means', async () => {
        ui.panel.querySelector('#mwi-labsim-level').value = '175';
        setSource('configure');

        await ui._onUpgradeAnalyze();

        for (const call of sim.calls) expect(call.roomLevel).toBe(175);
    });

    test('a source with nothing behind it falls through rather than analysing level 0', () => {
        game.skipLevels = {};
        ui.panel.querySelector('#mwi-labsim-level').value = '150';
        setSource('skip');

        expect(readout()).toBe('= L150');
        expect(ui._resolveTargetLevel('/monsters/mimic')).toMatchObject({ usedSource: 'configure', fellBack: true });
    });

    test('the choice survives being made — it is written down like its neighbours', async () => {
        setSource('skip');
        await settle();
        expect(storage.written['labSimUpgradeLevelSource_me']).toBe('skip');
    });

    test('the Single Sim room level is held to 1-1300 and the box shows the level that runs', async () => {
        const level = ui.panel.querySelector('#mwi-labsim-level');
        for (const [typed, shown] of [
            ['5000', '1300'],
            ['0', '1'],
            ['', '100'],
        ]) {
            level.value = typed;
            level.dispatchEvent(new Event('change', { bubbles: true }));
            expect(level.value).toBe(shown);
        }
        level.value = '99999';
        await ui._onSimulate();
        expect(level.value).toBe('1300');
        expect(sim.calls.at(-1)?.roomLevel).toBe(1300);
    });

    test('the Max hours boxes are rewritten to the hours that run, and the twin follows', () => {
        const single = ui.panel.querySelector('#mwi-labsim-maxhours');
        const upgrade = ui.panel.querySelector('#mwi-labsim-upgrade-maxhours');
        single.value = '1e3';
        single.dispatchEvent(new Event('change', { bubbles: true }));
        expect(single.value).toBe('1000');
        expect(upgrade.value).toBe('1000');
        upgrade.value = '0';
        upgrade.dispatchEvent(new Event('change', { bubbles: true }));
        expect(upgrade.value).toBe('1');
        expect(single.value).toBe('1');
    });

    test('the Level box allows any room level the finder can hand it, down to 1', () => {
        // The labyrinth level finder's window can resolve below 20, and the
        // Configure source writes into this box programmatically — bypassing
        // the browser's own min clamp, which only applies to typing and the
        // spinner. A min of 20 was therefore never a real floor, just a
        // misleading one for anybody who did type into the box by hand.
        expect(ui.panel.querySelector('#mwi-labsim-level').min).toBe('1');
    });
});

describe('a single-target result can be read against the last one', () => {
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = {};
        ui.buildPanel();
        await settle();
        ui._switchTab('maxlevel');
    });

    afterEach(() => {
        ui.destroy();
    });

    /** Run a fixed-level fight and record it the way `_onSimulate` does. */
    const simulate = async (roomLevel, { attempts = 1000, encounters = 700, deaths = 30, ownerId = 'me' } = {}) => {
        const simResult = {
            labyAttemptCount: attempts,
            encounters,
            deaths: { p1: deaths },
            simulatedTime: 3 * 3600 * 1e9,
        };
        ui._displaySimResults(simResult, '/monsters/mimic', roomLevel, 3, Date.now(), 'p1');
        await ui._recordSingleTargetRun(simResult, {
            monsterHrid: '/monsters/mimic',
            roomLevel,
            hours: 3,
            crates: [],
            playerHrid: 'p1',
            ownerId,
        });
    };

    const comparison = () => ui.panel.querySelector('#mwi-labsim-comparison');

    test('the first run has nothing to be read against, so no table is drawn', async () => {
        await simulate(130);

        expect(ui._comparison.runs).toHaveLength(1);
        expect(comparison().textContent).toBe('');
    });

    test('the second run brings up the comparison, with the first pinned as the baseline', async () => {
        await simulate(130, { encounters: 700 });
        await simulate(130, { encounters: 820 });

        const text = comparison().textContent;
        expect(text).toContain('Comparison (2 runs)');
        expect(text).toContain('★');
        expect(ui._comparison.baselineId).toBe(ui._comparison.runs[0].id);
        // 70% → 82% is the delta the table exists to show
        expect(text).toContain('+12.00%');
    });

    test('the table survives the run after it, still measuring from the pinned baseline', async () => {
        await simulate(130, { encounters: 700 });
        await simulate(130, { encounters: 820 });
        await simulate(130, { encounters: 650 });

        const text = comparison().textContent;
        expect(text).toContain('Comparison (3 runs)');
        expect(text).toContain('+12.00%');
        expect(text).toContain('-5.00%');
    });

    test('a run can be forgotten from the table', async () => {
        await simulate(130);
        await simulate(140);
        const doomed = ui._comparison.runs[1].id;

        comparison()
            .querySelector(`[data-labsim-cmp-delete="${doomed}"]`)
            .dispatchEvent(new window.Event('click', { bubbles: true }));
        await settle();

        expect(ui._comparison.runs.map((e) => e.id)).not.toContain(doomed);
        // One run left is not a comparison
        expect(comparison().textContent).toBe('');
    });

    test('and the lot can be cleared at once', async () => {
        await simulate(130);
        await simulate(140);
        await simulate(150);

        comparison()
            .querySelector('#mwi-labsim-cmp-clear')
            .dispatchEvent(new window.Event('click', { bubbles: true }));
        await settle();

        expect(ui._comparison.runs).toEqual([]);
        expect(comparison().textContent).toBe('');
    });

    test('pinning a different baseline re-reads every row against it', async () => {
        await simulate(130, { encounters: 700 });
        await simulate(130, { encounters: 820 });

        const select = comparison().querySelector('#mwi-labsim-cmp-baseline');
        select.value = ui._comparison.runs[1].id;
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();

        expect(ui._comparison.baselineId).toBe(ui._comparison.runs[1].id);
        // Read the other way round now: 82% → 70% is a loss
        expect(comparison().textContent).toContain('-12.00%');
    });

    test('a run that finished after a character switch is not recorded against the arriving character', async () => {
        // The run measured the character it started under. Joining the arriving
        // character's table it reads as their own "before" and skews every
        // delta the table draws.
        await simulate(130);
        game.characterId = 'alt';
        try {
            await simulate(160);
        } finally {
            game.characterId = 'me';
        }

        // Still the main's own single run, not an alt table holding the 160
        expect(ui._comparison.runs).toHaveLength(1);
        expect(ui._comparison.runs[0].settings.roomLevel).toBe(130);
        expect(storage.written['labSimComparisonRuns_alt']).toBeUndefined();
    });

    test('a Find Max result is a different question, so it does not join the table', async () => {
        await simulate(130);
        await simulate(140);

        ui._displayFindMaxResults(
            { cleared: true, maxLevel: 145, winRate: 0.72, threshold: 0.7, steps: 6, minLevel: 20, maxSearched: 200 },
            '/monsters/mimic',
            Date.now()
        );

        expect(ui._comparison.runs).toHaveLength(2);
        expect(ui.panel.querySelector('#mwi-labsim-comparison')).toBeNull();
    });
});

describe('a labyrinth run waiting for the live profile', () => {
    let releaseProfile;

    const profileResult = () => ({ players: game.players, selfHrid: game.players[0]?.hrid });

    const selectFight = () => {
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
    };

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.characterId = 'me';
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: {} }];
        game.editedDTOs = null;
        sim.calls = [];
        game.buildPlayers = () =>
            new Promise((resolve) => {
                releaseProfile = resolve;
            });
        ui.buildPanel();
        await settle();
        selectFight();
    });

    afterEach(() => {
        ui.destroy();
        game.buildPlayers = null;
        game.characterId = 'me';
        game.players = [];
        game.monsters = [];
        sim.calls = [];
    });

    test('rapid clicks start only one labyrinth worker run', async () => {
        const first = ui._onSimulate();
        const second = ui._onSimulate();
        releaseProfile(profileResult());
        await Promise.all([first, second]);

        expect(sim.calls).toHaveLength(1);
    });

    test('the run does not start after the character changes while the profile loads', async () => {
        const run = ui._onSimulate();
        game.characterId = 'alt';
        releaseProfile(profileResult());
        await run;

        expect(sim.calls).toHaveLength(0);
    });

    test('a destroyed panel cannot resume into a newer same-character run', async () => {
        const staleRun = ui._onSimulate();
        const releaseStale = releaseProfile;

        ui.destroy();
        ui.buildPanel();
        await settle();
        selectFight();
        const currentRun = ui._onSimulate();
        const releaseCurrent = releaseProfile;

        releaseStale(profileResult());
        await staleRun;
        expect(sim.calls).toHaveLength(0);

        releaseCurrent(profileResult());
        await currentRun;
        expect(sim.calls).toHaveLength(1);
    });

    test('choosing a monster applies its assigned loadout itself, not the first loadout sharing its name', () => {
        game.characterSetting = { labyrinthLoadoutMimic: 7 };
        game.loadoutNames = { 3: 'Lab', 7: 'Lab' };
        const applied = [];
        ui._editor.applyLoadoutByName = (loadout) => applied.push(loadout);
        try {
            ui._onMonsterChange('/monsters/mimic');
        } finally {
            delete ui._editor.applyLoadoutByName;
            game.characterSetting = null;
            game.loadoutNames = {};
        }

        expect(applied).toHaveLength(1);
        expect(applied[0]).toMatchObject({ id: '7', name: 'Lab' });
    });

    test('a rebuilt panel runs the fixed-level fight its unticked Find Max box shows', async () => {
        // Ticking Find Max set a flag on the singleton that destroy() left standing, so after a character
        // switch the fresh panel showed the box unticked and the Level box enabled, yet Simulate searched
        const box = ui.panel.querySelector('#mwi-labsim-findmax');
        box.checked = true;
        box.dispatchEvent(new window.Event('change'));
        ui.destroy();
        ui.buildPanel();
        await settle();
        selectFight();
        ui.panel.querySelector('#mwi-labsim-level').value = '140';

        expect(ui.panel.querySelector('#mwi-labsim-findmax').checked).toBe(false);
        const run = ui._onSimulate();
        releaseProfile(profileResult());
        await run;

        expect(sim.calls).toHaveLength(1);
        expect(sim.calls[0].roomLevel).toBe(140);
    });

    test('a single fight cannot preempt an upgrade analysis', async () => {
        ui._upgradeRunning = true;
        await ui._onSimulate();
        ui._upgradeRunning = false;

        expect(sim.calls).toHaveLength(0);
        expect(ui._runStarting).toBe(false);
    });

    test('a departed labyrinth result cannot draw or release a newer run', async () => {
        const runner = await import('./combat-sim-runner.js');
        let resolveOld;
        const worker = vi
            .spyOn(runner, 'runLabyrinthSimulation')
            .mockImplementationOnce(() => new Promise((resolve) => (resolveOld = resolve)));
        const oldRun = ui._onSimulate();
        releaseProfile(profileResult());
        await vi.waitFor(() => expect(worker).toHaveBeenCalledOnce());

        ui.destroy();
        game.characterId = 'alt';
        ui.buildPanel();
        await settle();
        ui.isRunning = true;
        const display = vi.spyOn(ui, '_displaySimResults');
        resolveOld({ labyAttemptCount: 100, encounters: 70, deaths: {}, simulatedTime: 3 * 3600 * 1e9 });
        await oldRun;

        try {
            expect(display).not.toHaveBeenCalled();
            expect(ui.isRunning).toBe(true);
        } finally {
            vi.restoreAllMocks();
        }
    });

    test('a cancelled labyrinth worker cannot clear the next same-character run', async () => {
        const runner = await import('./combat-sim-runner.js');
        let rejectOld;
        const worker = vi
            .spyOn(runner, 'runLabyrinthSimulation')
            .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectOld = reject)));
        const oldRun = ui._onSimulate();
        releaseProfile(profileResult());
        await vi.waitFor(() => expect(worker).toHaveBeenCalledOnce());

        ui.destroy();
        ui.buildPanel();
        await settle();
        ui.isRunning = true;
        rejectOld(new Error('Cancelled'));
        await oldRun;

        try {
            expect(ui.isRunning).toBe(true);
        } finally {
            vi.restoreAllMocks();
        }
    });

    test('a comparison store load cannot file a departed result under the arriving character', async () => {
        let releaseLoad;
        vi.spyOn(ui._comparison, 'load').mockImplementationOnce(
            () => new Promise((resolve) => (releaseLoad = resolve))
        );
        const recording = ui._recordSingleTargetRun(
            { labyAttemptCount: 100, encounters: 70, deaths: {}, simulatedTime: 3 * 3600 * 1e9 },
            { monsterHrid: '/monsters/mimic', roomLevel: 100, hours: 24, crates: [], playerHrid: 'p1', ownerId: 'me' }
        );

        ui.destroy();
        game.characterId = 'alt';
        delete storage.written.labSimComparisonRuns_alt;
        ui.buildPanel();
        await settle();
        releaseLoad();
        await recording;

        try {
            expect(ui._comparison.runs).toEqual([]);
            expect(storage.written.labSimComparisonRuns_alt).toBeUndefined();
        } finally {
            vi.restoreAllMocks();
        }
    });
});

describe('a labyrinth fight is never a task fight', () => {
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = {};
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: {} }];
        sim.calls = [];
        ui.buildPanel();
        await settle();
    });

    afterEach(() => {
        ui.destroy();
        game.players = [];
    });

    test('the Task Fight option is gone from the Configure tab', () => {
        // A labyrinth monster is not your combat task, so the taskDamage the box
        // applied pays nothing — the only thing ticking it could do was produce
        // a wrong number
        expect(ui.panel.querySelector('#mwi-labsim-taskfight')).toBeNull();
        expect(ui.panel.textContent).not.toContain('Task Fight');
    });

    test('and the simulation is told so outright rather than by an absent box', async () => {
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        await ui._onSimulate();

        expect(sim.calls).toHaveLength(1);
        expect(sim.calls[0].taskDamageMode).toBe('off');
    });

    test('nothing recorded from the panel carries the flag either', async () => {
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        await ui._onSimulate();

        expect(ui._comparison.runs).toHaveLength(1);
        expect(ui._comparison.runs[0].settings).not.toHaveProperty('taskFight');
    });
});

describe('the upgrade table reads like the combat sim’s', () => {
    /** One gold row and one token row, the shape `_renderUpgradeResults` takes. */
    const analysis = () => ({
        baseline: { winRate: 0.4962 },
        results: [
            {
                candidate: {
                    type: 'cross_slot',
                    description:
                        'Royal Nature Robe Top +7 + Royal Nature Robe Bottoms +7 → ' +
                        'Royal Fire Robe Top +7 + Royal Fire Robe Bottoms +7',
                },
                costType: 'gold',
                cost: 8879530,
                winRate: 0.5136,
                winRateDelta: 0.0174,
                metricType: 'winRate',
                costDetail: null,
            },
            {
                candidate: { type: 'labyrinth_buff', description: 'Fireball Lv48 → Lv53' },
                costType: 'token',
                tokenCost: 120,
                winRate: 0.52,
                winRateDelta: 0.02,
                metricType: 'winRate',
            },
        ],
    });

    let host;
    let container;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [];
        game.skipLevels = {};
        rowActions.wired = [];
        ui.buildPanel();
        await settle();

        host = document.createElement('div');
        container = document.createElement('div');
        host.appendChild(container);
        document.body.appendChild(host);
    });

    afterEach(() => {
        host.remove();
        ui.destroy();
    });

    test.each(['table', 'cards'])('the %s cost cell hover says a worn piece has no buyers', (view) => {
        const previousView = ui._viewChoices;
        try {
            ui._viewChoices = { wide: view, narrow: view };
            const result = analysis();
            result.results[0].costDetail = {
                buys: [{ name: 'Fire Top', enhancementLevel: 7, price: 8879530 }],
                credits: [{ name: 'Nature Top', enhancementLevel: 0, price: 0, noSalePrice: true, noBuyers: true }],
                gross: 8879530,
                net: 8879530,
            };
            ui._renderUpgradeResults(result, container);
            // The table keeps it in a hover; the cards lift every hover into the card's own explanations
            const why = 'No buyers for your +0 Nature Top, so nothing back.';
            const hover = container.querySelector(`[title="${why}"]`);
            if (view === 'table') expect(hover).not.toBeNull();
            else expect(container.textContent).toContain(why);
            expect(ui._renderCostBreakdown(result.results[0].costDetail)).toContain('no buyers, so nothing back');
        } finally {
            ui._viewChoices = previousView;
        }
    });

    test.each(['table', 'cards'])('local item requirements stay visible in %s view', async (view) => {
        const dm = (await import('../../core/data-manager.js')).default;
        const details = vi.spyOn(dm, 'getItemDetails').mockReturnValue({
            name: 'Refined Boots',
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/defense', level: 95 }] },
        });
        const skills = vi.spyOn(dm, 'getSkills').mockReturnValue([{ skillHrid: '/skills/defense', level: 88 }]);
        const previousView = ui._viewChoices;
        try {
            ui._viewChoices = { wide: view, narrow: view };
            const result = analysis();
            result.results[0].candidate.upgradeHrid = '/items/lab_boots_refined';
            result.results[0].candidate.upgradeLevel = 12;
            ui._renderUpgradeResults(result, container);
            const warning = container.querySelector('[data-item-requirement-hrid]');
            expect(warning?.textContent).toBe('For you: Needs Defense 95 (you: 88)');
            expect(warning.closest('[style*="display:none"], [style*="display: none"]')).toBeNull();
        } finally {
            details.mockRestore();
            skills.mockRestore();
            ui._viewChoices = previousView;
        }
    });

    test('every row carries whatever the shared builder emits, in both tables', () => {
        ui._renderUpgradeResults(analysis(), container);

        const emitted = [...container.querySelectorAll('[data-shared-action]')].map((b) =>
            b.getAttribute('data-shared-action')
        );
        expect(emitted).toContain('Fireball Lv48 → Lv53');
        expect(emitted.some((d) => d.startsWith('Royal Nature Robe Top +7'))).toBe(true);
    });

    test('at phone width the actions move to the expanded row: inline set plus a cue beside the name, a copy inside', () => {
        ui._renderUpgradeResults(analysis(), container);

        // Gold rows already had a detail row; the copy sits in it, ahead of the cost breakdown
        const goldRow = container.querySelector('tr[data-gold-row="0"]');
        const goldDetail = container.querySelector('[data-gold-detail="0"]');
        const inline = goldRow.querySelector('td:first-child .mwi-ract-inline [data-shared-action]');
        const copy = goldDetail.querySelector('.mwi-ract-detail [data-shared-action]');
        expect(inline).not.toBeNull();
        expect(copy.getAttribute('data-shared-action')).toBe(inline.getAttribute('data-shared-action'));
        expect(goldRow.querySelector('td:first-child .mwi-ract-cue')).not.toBeNull();

        // A token row had no detail row: it gets one that holds only the actions, opened by the row
        const tokenRow = container.querySelector('tr[data-token-row="0"]');
        const tokenDetail = container.querySelector('[data-token-detail="0"]');
        expect(tokenRow.classList.contains('mwi-ract-row')).toBe(true);
        expect(tokenDetail.classList.contains('mwi-ract-only')).toBe(true);
        expect(tokenDetail.querySelector('.mwi-ract-detail [data-shared-action]')).not.toBeNull();
        expect(tokenDetail.style.display).toBe('none');
        tokenRow.click();
        expect(tokenDetail.style.display).toBe('table-row');
        tokenRow.click();
        expect(tokenDetail.style.display).toBe('none');
    });

    test('and they are given their behaviour once the strings are in the document', () => {
        ui._renderUpgradeResults(analysis(), container);

        expect(rowActions.wired).toContain(container);
    });

    test('re-sorting rebuilds the rows, so it wires them again', () => {
        ui._renderUpgradeResults(analysis(), container);
        const before = rowActions.wired.length;

        container.querySelector('th[data-sort-key="cost"]').dispatchEvent(new window.Event('click', { bubbles: true }));

        expect(rowActions.wired.length).toBeGreaterThan(before);
    });

    test('a long upgrade name wraps instead of running off the panel on one line', () => {
        ui._renderUpgradeResults(analysis(), container);

        const nameCells = [...container.querySelectorAll('td')].filter((td) =>
            td.textContent.includes('Royal Fire Robe Top')
        );
        expect(nameCells.length).toBeGreaterThan(0);
        for (const cell of nameCells) {
            expect(cell.getAttribute('style')).toContain('white-space:normal');
        }
    });

    test('the measured columns still never wrap — only the name does', () => {
        ui._renderUpgradeResults(analysis(), container);

        const costCell = container.querySelector('tr[data-gold-row="0"] td:nth-child(2)');
        expect(costCell.getAttribute('style')).toContain('white-space:nowrap');
    });

    test('the remembered-run banner Clear button forgets the saved run and removes itself', async () => {
        ui._restoredUpgradeAt = Date.now();
        ui._restoredUpgradeMeta = { characterName: 'Millennium44' };
        ui._renderUpgradeResults(analysis(), container);

        const clearBtn = container.querySelector('[data-clear-remembered-upgrade]');
        expect(clearBtn).toBeTruthy();
        expect(container.textContent).toContain('Showing results remembered from');

        clearBtn.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(ui._restoredUpgradeAt).toBeNull();
        expect(ui._restoredUpgradeMeta).toBeNull();
        expect(container.querySelector('[data-clear-remembered-upgrade]')).toBeNull();
        expect(container.textContent).not.toContain('Showing results remembered from');
        // The table goes with the saved copy: it was only ever the remembered one
        expect(container.textContent).not.toContain('Fireball');
        expect(container.innerHTML).toBe('');
    });

    test('Clear puts the footer back to the idle text', async () => {
        ui._restoredUpgradeAt = Date.now();
        ui._restoredUpgradeMeta = { characterName: 'Millennium44' };
        ui._renderUpgradeResults(analysis(), container);
        ui._activeTab = 'upgrade';
        ui._setStatus('All-fights analysis complete: 5 upgrades across 1 fights, 6 simulations.');
        container.querySelector('[data-clear-remembered-upgrade]').click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toBe(
            'Select a monster in Configure, then use Single Sim or Upgrade to simulate.'
        );
    });

    test('Clear leaves the footer alone while another run owns it', async () => {
        ui._restoredUpgradeAt = Date.now();
        ui._restoredUpgradeMeta = { characterName: 'Millennium44' };
        ui._renderUpgradeResults(analysis(), container);
        ui._activeTab = 'upgrade';
        ui._skillingRunning = true;
        ui._setStatus('Skilling run going');
        container.querySelector('[data-clear-remembered-upgrade]').click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        ui._skillingRunning = false;
        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toBe('Skilling run going');
    });

    test('Clear does not touch the panel a character switch built while the write was out', async () => {
        ui._restoredUpgradeAt = Date.now();
        ui._restoredUpgradeMeta = { characterName: 'Millennium44' };
        ui._renderUpgradeResults(analysis(), container);
        container.querySelector('[data-clear-remembered-upgrade]').click();
        // The switch lands inside the write: the panel is rebuilt for the arriving character, whose own restored
        // table must stand
        ui.destroy();
        game.characterId = 'alt';
        try {
            ui.buildPanel();
            ui._restoredUpgradeAt = 777;
            ui._rememberedLabResults = { results: [{}] };
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            expect(ui._restoredUpgradeAt).toBe(777);
            expect(ui._rememberedLabResults).not.toBeNull();
        } finally {
            game.characterId = 'me';
        }
    });

    test('Clear leaves a run that took the panel while the write was out alone', async () => {
        ui._restoredUpgradeAt = Date.now();
        ui._restoredUpgradeMeta = { characterName: 'Millennium44' };
        ui._renderUpgradeResults(analysis(), container);
        container.querySelector('[data-clear-remembered-upgrade]').click();
        ui._upgradeRunStarted = true;
        await Promise.resolve();
        await Promise.resolve();
        expect(container.textContent).toContain('Fireball');
        ui._upgradeRunStarted = false;
    });
});

describe('the skilling crate dropdowns follow the equipped crates', () => {
    beforeEach(() => {
        game.labyrinth = null;
        game.characterSetting = null;
    });
    afterEach(() => {
        ui.destroy();
        game.labyrinth = null;
        game.characterSetting = null;
    });

    test('default to what the character has equipped, not a hardcoded Expert', async () => {
        game.labyrinth = {
            isActive: true,
            teaCrateItemHrid: '/items/advanced_tea_crate',
            coffeeCrateItemHrid: '/items/basic_coffee_crate',
            foodCrateItemHrid: '',
        };
        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.querySelector('#mwi-labsim-skilling-tea').value).toBe('/items/advanced_tea_crate');
        expect(ui.panel.querySelector('#mwi-labsim-coffee').value).toBe('/items/basic_coffee_crate');
        // No food crate equipped reads as None, not the old hardcoded Expert
        expect(ui.panel.querySelector('#mwi-labsim-food').value).toBe('');
        // The skilling tab offers the tea crate only: coffee and food do not reach a skilling room
        expect(ui.panel.querySelector('#mwi-labsim-skilling-coffee')).toBeNull();
        expect(ui.panel.querySelector('#mwi-labsim-skilling-food')).toBeNull();
        expect(ui._getSkillingCrates()).toEqual(['/items/advanced_tea_crate']);
    });

    test('a manual pick opts out, so a later read does not drag it back', async () => {
        game.labyrinth = { isActive: true, teaCrateItemHrid: '/items/advanced_tea_crate' };
        ui.buildPanel();
        await Promise.resolve();

        const tea = ui.panel.querySelector('#mwi-labsim-skilling-tea');
        tea.value = '/items/expert_tea_crate';
        tea.dispatchEvent(new Event('change'));
        ui._getSkillingCrates(); // re-reads, and would re-sync if not opted out

        expect(tea.value).toBe('/items/expert_tea_crate');
    });

    test('the row breakdown explains a saved trigger of zero or below, and none for an unset one', () => {
        const row = { skillName: 'Alchemy', skillHrid: '/skills/alchemy', roomLevel: 108 };
        const zero = { getSkipThreshold: () => 0, getEffectiveLevel: () => 108, hasSkillSkipSetting: () => true };
        expect(ui._skillingRowBreakdown(row, true, zero, '')).toContain('trigger 0:');
        const unset = { ...zero, hasSkillSkipSetting: () => false };
        expect(ui._skillingRowBreakdown(row, true, unset, '')).not.toContain('trigger');
    });

    test('the row breakdown spells out the room and success working', () => {
        const clearRate = {
            getSkipThreshold: () => 67,
            getEffectiveLevel: () => 108,
            hasSkillSkipSetting: () => true,
        };
        const row = {
            skillName: 'Alchemy',
            skillHrid: '/skills/alchemy',
            roomLevel: 174,
            baseLevel: 106,
            effectiveLevel: 112,
            skillLevelBonus: 6,
            levelDelta: -62,
            levelBonus: -0.62,
            successBonus: 0.05,
            successChance: 0.34,
            doubleChance: 0.1,
            workPower: 120,
            progressPerSuccess: 120,
            targetProgress: 1740,
            attempts: 27,
            clearChance: 0.296,
        };
        const text = ui._skillingRowBreakdown(row, true, clearRate, 'Expert tea · Expert coffee');

        expect(text).toContain('Room 174 — the hardest room you still fight');
        expect(text).toContain('trigger 67:'); // explains the − 1 in words
        expect(text).toContain('Effective level 112 = base 106 + 6 buffs');
        expect(text).toContain('Level gap: 112 − 174 = -62');
        expect(text).toContain('34.0%'); // success chance
        expect(text).toContain('Clear 29.6%');
        expect(text).toContain('Crates: Expert tea · Expert coffee');
    });

    test('tearing the panel down forgets the manual pick, so the next character is read afresh', async () => {
        // destroy() runs on a character switch — the feature is disabled and
        // re-initialised around it. An opt-out that outlives the panel leaves
        // the arriving character's dropdowns on the markup's hardcoded Expert.
        game.labyrinth = { isActive: true, teaCrateItemHrid: '/items/advanced_tea_crate' };
        ui.buildPanel();
        await Promise.resolve();
        const tea = ui.panel.querySelector('#mwi-labsim-skilling-tea');
        tea.value = '/items/expert_tea_crate';
        tea.dispatchEvent(new Event('change'));
        expect(ui._skillingCratesUserSet).toBe(true);

        ui.destroy();

        expect(ui._skillingCratesUserSet).toBe(false);
        expect(ui._combatCratesUserSet).toBe(false);

        // The arriving character's crates, not the departing one's pick
        game.labyrinth = { isActive: true, teaCrateItemHrid: '/items/basic_tea_crate' };
        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.querySelector('#mwi-labsim-skilling-tea').value).toBe('/items/basic_tea_crate');
    });

    test('tearing the panel down forgets what the departing character could clear', async () => {
        // `_maxLevelByMonster` is the highest room level the sim found this
        // character clearing, and it is only ever computed for a monster that is
        // missing from it — so one that outlives the panel is handed to the
        // arriving character's fight setup as their own `simMaxLevel`. The rest
        // are readings of the same build that are redrawn, not re-derived.
        ui._maxLevelByMonster = { '/monsters/cyclops': 260 };
        ui._allFightsResult = { rows: [{ monsterHrid: '/monsters/cyclops' }] };
        ui._upgradePlayerName = 'Departing';
        ui._houseScanNote = '3 rooms';
        ui._restoredUpgradeAt = 1000;
        ui._restoredUpgradeMeta = { characterName: 'Departing' };

        ui.destroy();

        expect(ui._maxLevelByMonster).toEqual({});
        expect(ui._allFightsResult).toBeNull();
        expect(ui._upgradePlayerName).toBeNull();
        expect(ui._houseScanNote).toBeNull();
        expect(ui._restoredUpgradeAt).toBeNull();
        expect(ui._restoredUpgradeMeta).toBeNull();
    });

    test('an imported build runs under its own crates and levels, and a reset brings yours back', async () => {
        game.labyrinth = {
            isActive: true,
            teaCrateItemHrid: '/items/advanced_tea_crate',
            coffeeCrateItemHrid: '/items/advanced_coffee_crate',
            foodCrateItemHrid: '/items/basic_food_crate',
        };
        game.characterInfo = { labyrinthCombatDamageLevel: 3 };
        ui.buildPanel();
        await Promise.resolve();
        ui._tokenBuffOverrides = { labyrinthCombatDamageLevel: 5 };
        const own = ui.getSelectedCrates();
        const { onLabyrinthImport, onRender, labyrinthSetup } = ui._editor.options;
        ui._editor.getSelfHrid = () => self;
        ui._editor.applyLoadoutByName = vi.fn();
        let self = null;
        const theirs = {
            levels: { labyrinthCombatDamageLevel: 9, labyrinthExperienceLevel: 8 },
            crates: ['/items/expert_tea_crate'],
        };

        // A Sim max level found under your crates and levels is not the import's, even for the same build
        ui._storeMaxLevel('/monsters/mimic', 200);
        expect(ui._maxLevelFor('/monsters/mimic')).toBe(200);
        onLabyrinthImport(theirs);
        expect(ui._maxLevelFor('/monsters/mimic')).toBe(0);
        // A second import that does not say runs under yours, not the first one's
        onLabyrinthImport({ levels: null, crates: null });
        expect(labyrinthSetup().crates).toEqual(own);
        expect(labyrinthSetup().levels.labyrinthCombatDamageLevel).toBe(5);
        // and a level typed for it stays with it
        const typeDamage = (value) => {
            const input = ui.panel.querySelector('[data-lab-token-buff="labyrinthCombatDamageLevel"]');
            input.value = value;
            input.dispatchEvent(new Event('change'));
        };
        typeDamage('11');
        expect(labyrinthSetup().levels.labyrinthCombatDamageLevel).toBe(11);
        expect(ui._tokenBuffOverrides).toEqual({ labyrinthCombatDamageLevel: 5 });

        onLabyrinthImport(theirs);
        expect(labyrinthSetup().crates).toEqual(['/items/expert_tea_crate']);
        expect(labyrinthSetup().levels.labyrinthCombatDamageLevel).toBe(9);
        typeDamage('7');
        expect(labyrinthSetup().levels.labyrinthCombatDamageLevel).toBe(7);

        // Find Max reads the import's own combat level and Experience upgrade, not yours
        ui._displayFindMaxResults(
            { cleared: true, maxLevel: 80, winRate: 0.9, threshold: 0.9, steps: 3, minLevel: 20, maxSearched: 200 },
            '/monsters/mimic',
            Date.now(),
            [],
            0,
            { hrid: 'player1' }
        );
        expect(ui.panel.querySelector('#mwi-labsim-results').textContent).toContain('Recommended skip: 21');
        expect(game.xpCalls.at(-1)[6]).toBe(8);

        // Reset to live is about the build on screen; your own typed levels are still there afterwards
        ui.panel.querySelector('#mwi-labsim-buffs-reset').click();
        expect(labyrinthSetup().levels.labyrinthCombatDamageLevel).toBe(3);
        expect(ui._tokenBuffOverrides).toEqual({ labyrinthCombatDamageLevel: 5 });

        // All fights are your saved loadouts, so an imported build's crates never reach them
        ui.panel.querySelector('#mwi-labsim-upgrade-scope').value = 'all';
        await ui._onUpgradeAnalyze();
        expect(ui._upgradeRunning).toBeFalsy();
        expect(ui.panel.textContent).toContain('These fights use your saved loadouts');

        // Nor does picking a monster dress the build in your saved loadout
        game.characterSetting = { labyrinthLoadoutMimic: 7 };
        ui._onMonsterChange('/monsters/mimic');
        expect(ui._editor.applyLoadoutByName).not.toHaveBeenCalled();
        game.characterSetting = null;

        onRender();
        expect(labyrinthSetup().crates).toEqual(['/items/expert_tea_crate']);
        self = 'player1';
        onRender();
        expect(labyrinthSetup().crates).toEqual(own);
        expect(labyrinthSetup().levels.labyrinthCombatDamageLevel).toBe(5);
        game.characterInfo = null;
    });

    test('combat crate dropdowns also default to the equipped crates', async () => {
        game.labyrinth = {
            isActive: true,
            teaCrateItemHrid: '/items/advanced_tea_crate',
            coffeeCrateItemHrid: '/items/advanced_coffee_crate',
            foodCrateItemHrid: '/items/basic_food_crate',
        };
        ui.buildPanel();
        await Promise.resolve();

        expect(ui.panel.querySelector('#mwi-labsim-coffee').value).toBe('/items/advanced_coffee_crate');
        expect(ui.panel.querySelector('#mwi-labsim-food').value).toBe('/items/basic_food_crate');
    });
});

describe('a skilling run only weighs what the skill being run can feel', () => {
    const ITEMS = {
        '/items/holy_chisel': {
            name: 'Holy Chisel',
            equipmentDetail: { type: '/equipment_types/crafting_tool', noncombatStats: { craftingSpeed: 0.3 } },
        },
        '/items/holy_pot': {
            name: 'Holy Pot',
            equipmentDetail: { type: '/equipment_types/cooking_tool', noncombatStats: { cookingSpeed: 0.3 } },
        },
        '/items/philosophers_necklace': {
            name: "Philosopher's Necklace",
            equipmentDetail: { type: '/equipment_types/neck', noncombatStats: { skillingEfficiency: 0.02 } },
        },
        '/items/combat_necklace': {
            name: 'Combat Necklace',
            equipmentDetail: { type: '/equipment_types/neck', combatStats: { stabAccuracy: 0.1 } },
        },
    };
    const gameData = { itemDetailMap: ITEMS };
    const worn = {
        '/equipment_types/crafting_tool': { hrid: '/items/holy_chisel', enhancementLevel: 5 },
        '/equipment_types/cooking_tool': { hrid: '/items/holy_pot', enhancementLevel: 3 },
        '/equipment_types/neck': { hrid: '/items/combat_necklace', enhancementLevel: 0 },
    };

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
    });

    afterEach(() => {
        ui.destroy();
    });

    test('another skill’s tool is taken out of the kit a single-skill run weighs', () => {
        // The complaint: a Cooking run spending a room evaluation on "Holy
        // Chisel +5 → +7", which is a crafting tool and cannot move a cooking
        // room by any amount
        const scoped = ui._scopeSkillEquipmentMap({}, { equipment: worn }, '/skills/cooking', gameData);

        expect(scoped['/skills/cooking']['/equipment_types/crafting_tool']).toBeUndefined();
        expect(scoped['/skills/cooking']['/equipment_types/cooking_tool']).toBeDefined();
    });

    test('and put back for the skill it belongs to', () => {
        const scoped = ui._scopeSkillEquipmentMap({}, { equipment: worn }, '/skills/crafting', gameData);

        expect(scoped['/skills/crafting']['/equipment_types/crafting_tool']).toBeDefined();
        expect(scoped['/skills/crafting']['/equipment_types/cooking_tool']).toBeUndefined();
    });

    test('a piece with no skilling stats at all is left alone, so a swap into it is still priced', () => {
        const scoped = ui._scopeSkillEquipmentMap({}, { equipment: worn }, '/skills/cooking', gameData);

        expect(scoped['/skills/cooking']['/equipment_types/neck']?.hrid).toBe('/items/combat_necklace');
    });

    test('the kit is materialised even where no loadout is assigned, or the base kit leaks back in', () => {
        // The analysis falls back to the character's base equipment when the map
        // has no entry for a skill — which is the unscoped kit all over again
        const scoped = ui._scopeSkillEquipmentMap({}, { equipment: worn }, '/skills/cooking', gameData);

        expect(scoped['/skills/cooking']).toBeDefined();
    });

    test('every skill keeps its own kit when the run is over all of them', () => {
        const map = { '/skills/crafting': worn };

        expect(ui._scopeSkillEquipmentMap(map, { equipment: worn }, null, gameData)).toBe(map);
    });
});

describe('what one more level of a community buff is worth to a skilling room', () => {
    const gameData = { itemDetailMap: {}, houseRoomDetailMap: {}, labyrinthCrateDetailMap: {} };
    const player = () => ({
        cookingLevel: 100,
        foragingLevel: 100,
        equipment: {},
        houseRooms: {},
        tokenUpgrades: {},
        communityBuffLevels: { productionEfficiency: 5, enhancingSpeed: 0, gatheringQuantity: 3, experience: 4 },
    });

    /** Run the pass for one skill and hand back what it appended. */
    const run = async (targetSkill, dto = player()) => {
        const analysisResult = { baseline: { clearRate: 0, xpPerRoom: 0 }, results: [] };
        await ui._runSkillingCommunityPass({
            dto,
            roomLevel: { '/skills/cooking': 100, '/skills/foraging': 100 },
            crateHrids: [],
            skillEquipmentMap: {},
            targetSkill,
            gameData,
            analysisResult,
        });
        return analysisResult;
    };

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
        ui._skillingAborted = false;
    });

    afterEach(() => {
        ui.destroy();
    });

    test('the efficiency buff moves a production room’s clear rate', async () => {
        const { results } = await run('/skills/cooking');
        const row = results.find((r) => r.candidate.buffKey === 'productionEfficiency');

        expect(row.costType).toBe('community');
        expect(row.clearRateDelta).toBeGreaterThan(0);
    });

    test('the Experience buff moves what the room pays rather than how often it clears', async () => {
        const { results } = await run('/skills/cooking');
        const row = results.find((r) => r.candidate.buffKey === 'experience');

        expect(row.metricType).toBe('xpPerRoom');
        expect(row.xpPerRoomDelta).toBeGreaterThan(0);
        expect(row.clearRateDelta).toBeCloseTo(0, 10);
    });

    test('and its current level is part of the baseline it is measured from', async () => {
        // Not a fresh question: the level has been on the DTO all along and was
        // dropped on the way into the buff array, so the XP baseline every row
        // is read against was the one with the buff switched off
        const withBuff = await run('/skills/cooking');
        const without = await run('/skills/cooking', { ...player(), communityBuffLevels: { experience: 0 } });

        expect(withBuff.baseline.xpPerRoom).toBeGreaterThan(without.baseline.xpPerRoom);
    });

    test('a Cooking run is never offered the gathering buff', async () => {
        const { results } = await run('/skills/cooking');

        expect(results.map((r) => r.candidate.buffKey)).not.toContain('gatheringQuantity');
    });

    test('a Foraging run is, and it moves the room', async () => {
        const { results } = await run('/skills/foraging');
        const row = results.find((r) => r.candidate.buffKey === 'gatheringQuantity');

        expect(row.clearRateDelta).toBeGreaterThan(0);
    });

    test('a buff already at the cap has no next level to donate for', async () => {
        const maxed = { ...player(), communityBuffLevels: { productionEfficiency: 20, experience: 4 } };
        const { results } = await run('/skills/cooking', maxed);

        expect(results.map((r) => r.candidate.buffKey)).toEqual(['experience']);
    });

    test('a Stop click lands between candidates rather than at the end of the run', async () => {
        ui._skillingAborted = true;
        const { results } = await run('/skills/cooking');

        expect(results).toEqual([]);
    });
});

describe('the skilling upgrade tables give a community buff one of its own', () => {
    const analysis = () => ({
        baseline: { clearRate: 0.62, xpPerRoom: 5000 },
        results: [
            {
                candidate: { type: 'community_buff', buffKey: 'experience', description: 'Experience Lv4 → Lv5' },
                costType: 'community',
                cost: null,
                cowbellCost: 20,
                clearRate: 0.62,
                clearRateDelta: 0,
                xpPerRoom: 5125,
                xpPerRoomDelta: 125,
                metricType: 'xpPerRoom',
            },
            {
                candidate: { type: 'skilling_gear', description: 'Holy Pot +5 (cooking)', skillKey: '/skills/cooking' },
                costType: 'gold',
                cost: 1000,
                clearRate: 0.65,
                clearRateDelta: 0.03,
                metricType: 'clearRate',
            },
        ],
    });

    let container;

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        container.remove();
        ui.destroy();
    });

    test('the row is drawn, in a table of its own rather than among the gear', () => {
        ui._renderSkillingUpgradeResults(analysis(), container);

        expect(container.textContent).toContain('Community Buffs');
        expect(container.textContent).toContain('Experience Lv4 → Lv5');
    });

    test('with the XP it buys, since a wisdom level buys no clears', () => {
        ui._renderSkillingUpgradeResults(analysis(), container);

        expect(container.textContent).toContain('+125.0');
    });

    test('and the cowbell rate rather than a gold price it has not got', () => {
        // A community buff level is the whole server's donated minutes; the only
        // price the game names is the cowbells per minute of uptime
        ui._renderSkillingUpgradeResults(analysis(), container);

        expect(container.textContent).toContain('20/min');
        expect(container.textContent).toContain('Lv20 (max)');
    });

    test('a run with no community rows draws no community table', () => {
        const result = analysis();
        result.results = result.results.filter((r) => r.costType !== 'community');

        ui._renderSkillingUpgradeResults(result, container);

        expect(container.textContent).not.toContain('Community Buffs');
    });
});

describe('a Skilling gear row unfolds into what it is buying', () => {
    /** A gold row with a breakdown behind it, as the analysis now hands one over */
    const geared = (over = {}) => ({
        baseline: { clearRate: 0.62 },
        results: [
            {
                candidate: {
                    type: over.type || 'skilling_gear',
                    description: over.description || "Plate Body +3 → Lumberjack's Top +5 (woodcutting)",
                    skillKey: '/skills/woodcutting',
                    currentLevel: 3,
                    upgradeLevel: 5,
                    ...(over.candidate || {}),
                },
                costType: 'gold',
                cost: over.cost ?? 40_000_000,
                costDetail:
                    'costDetail' in over
                        ? over.costDetail
                        : {
                              buys: [{ name: "Lumberjack's Top", enhancementLevel: 5, price: 40_000_000 }],
                              credits: [],
                              unpriced: [],
                              gross: 40_000_000,
                              net: 40_000_000,
                          },
                clearRate: 0.68,
                clearRateDelta: 0.06,
                metricType: 'clearRate',
            },
        ],
    });

    let container;

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        container.remove();
        ui.destroy();
    });

    test.each(['table', 'cards'])('local item requirements stay visible in %s view', async (view) => {
        const dm = (await import('../../core/data-manager.js')).default;
        const details = vi.spyOn(dm, 'getItemDetails').mockReturnValue({
            name: 'Refined Boots',
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/defense', level: 95 }] },
        });
        const skills = vi.spyOn(dm, 'getSkills').mockReturnValue([{ skillHrid: '/skills/defense', level: 88 }]);
        const previousView = ui._viewChoices;
        try {
            ui._viewChoices = { wide: view, narrow: view };
            const result = geared();
            result.results[0].candidate.upgradeHrid = '/items/lab_boots_refined';
            result.results[0].candidate.upgradeLevel = 12;
            ui._renderSkillingUpgradeResults(result, container);
            const warning = container.querySelector('[data-item-requirement-hrid]');
            expect(warning?.textContent).toBe('For you: Needs Defense 95 (you: 88)');
            expect(warning.closest('[style*="display:none"], [style*="display: none"]')).toBeNull();
        } finally {
            details.mockRestore();
            skills.mockRestore();
            ui._viewChoices = previousView;
        }
    });

    test('the detail is folded away until the row is clicked', () => {
        ui._renderSkillingUpgradeResults(geared(), container);

        const detail = container.querySelector('[data-skilling-gold-detail="0"]');
        expect(detail).not.toBeNull();
        expect(detail.style.display).toBe('none');

        container.querySelector('[data-skilling-gold-row="0"]').click();
        expect(detail.style.display).toBe('table-row');
    });

    test('the actions sit beside the name for a wide window and are repeated in the unfolded row for a phone', () => {
        ui._renderSkillingUpgradeResults(geared(), container);

        const nameCell = container.querySelector('[data-skilling-gold-row="0"] td:nth-child(2)');
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');
        const inline = nameCell.querySelectorAll('.mwi-ract-inline [data-shared-action]');
        const copy = detail.querySelectorAll('.mwi-ract-detail [data-shared-action]');
        expect(inline).toHaveLength(1);
        expect(copy).toHaveLength(1);
        expect(nameCell.querySelector('.mwi-ract-cue')).not.toBeNull();
        // The copy leads the detail, ahead of the breakdown slot
        expect(detail.querySelector('td').firstElementChild.classList.contains('mwi-ract-detail')).toBe(true);
    });

    test('and names the rate it moved, against the baseline it moved it from', () => {
        ui._renderSkillingUpgradeResults(geared(), container);
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        // The clear-rate equivalent of the combat table's win-rate line
        expect(detail.textContent).toContain('68.00%');
        expect(detail.textContent).toContain('62.00%');
        expect(detail.textContent).toContain('+6.00%');
    });

    test('says what kind of purchase it is, since a piece you do not own is priced at +5', () => {
        ui._renderSkillingUpgradeResults(geared(), container);
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        expect(detail.textContent).toContain('do not own yet');
        expect(detail.textContent).toContain('+5');
        expect(detail.textContent).toContain('woodcutting');
    });

    test('an enhancement of what you already wear says that instead', () => {
        ui._renderSkillingUpgradeResults(
            geared({ type: 'enhancement', description: 'Holy Hatchet +3 → +5' }),
            container
        );
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        expect(detail.textContent).toContain('already wear');
        expect(detail.textContent).toContain('+3 → +5');
        expect(detail.textContent).not.toContain('do not own yet');
    });

    test('itemises the purchase and totals it', () => {
        ui._renderSkillingUpgradeResults(geared(), container);
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        expect(detail.textContent).toContain("Buy Lumberjack's Top +5");
        expect(detail.textContent).toContain('40,000,000');
    });

    test('a dash in the Cost column is explained as no listing, not as free', () => {
        ui._renderSkillingUpgradeResults(
            geared({
                cost: null,
                costDetail: {
                    buys: [{ name: "Lumberjack's Top", enhancementLevel: 5, price: null }],
                    credits: [],
                    unpriced: ["Lumberjack's Top"],
                    gross: null,
                    net: null,
                },
            }),
            container
        );
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        expect(detail.textContent).toContain('no market listing');
        // The measurement survives a missing price — and the sentence is shared
        // with a table ranked on win rate, so it names neither
        expect(detail.textContent).toContain('measured delta is still accurate');
    });

    test('and a cost that looks too high says which gear it is not crediting, and why', () => {
        ui._renderSkillingUpgradeResults(
            geared({
                costDetail: {
                    buys: [{ name: "Lumberjack's Top", enhancementLevel: 5, price: 40_000_000 }],
                    credits: [],
                    unpriced: [],
                    kept: [{ name: 'Plate Body', enhancementLevel: 3, price: 410_000_000 }],
                    keptValue: 410_000_000,
                    gross: 40_000_000,
                    net: 40_000_000,
                },
            }),
            container
        );
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        expect(detail.textContent).toContain('Keeping Plate Body +3');
        expect(detail.textContent).toContain('410,000,000');
        expect(detail.textContent).toContain('combat gear you keep in a loadout');
        // Not the labyrinth armor wording: there is no setting for this one
        expect(detail.textContent).not.toContain('Keep gear the forced armor swaps replace');
    });

    test('a checked swap that keeps a piece says an unreached loadout wears it, not the armor setting', () => {
        const costDetail = {
            kept: [{ name: 'Sinister Cape', enhancementLevel: 5, price: 90_000_000 }],
            keptValue: 90_000_000,
        };
        const checked = ui._renderAllFightsNotes({ costDetail, candidate: { checkedSwap: true } });
        expect(checked).toContain('a loadout this swap does not reach still wears it');
        expect(checked).not.toContain('Keep gear the forced armor swaps replace');

        // The forced armor swaps keep their own reason
        const forced = ui._renderAllFightsNotes({ costDetail, candidate: {} });
        expect(forced).toContain('Keep gear the forced armor swaps replace');
    });

    test('a row the analysis could not explain says so rather than drawing an empty box', () => {
        ui._renderSkillingUpgradeResults(geared({ costDetail: null }), container);
        const detail = container.querySelector('[data-skilling-gold-detail="0"]');

        expect(detail.textContent).toContain('No cost breakdown available');
    });
});

/**
 * Choosing the labyrinth tokens a simulation runs under.
 *
 * The Configure tab's Labyrinth Buffs section was a readout: it printed what
 * the live run had bought and nothing could be asked of it. A simulator whose
 * buffs can only be the ones you already own cannot answer "would Damage 8 get
 * me through the Eye Watcher", which is the question people open it with.
 *
 * The arithmetic is asserted in `lab-token-buffs.test.js`. What is worth
 * asserting here is the wiring: that a level typed into the section reaches the
 * simulations, that it is remembered, and — the failure this feature can
 * produce and nothing else can — that the panel says out loud when the run it
 * is reporting is not the live character's.
 */
describe('the labyrinth tokens a simulation runs under can be chosen', () => {
    const openSection = () => ui.panel.querySelector('#mwi-labsim-buffs-header').click();
    const damageInput = () => ui.panel.querySelector('[data-lab-token-buff="labyrinthCombatDamageLevel"]');
    const setDamage = (value) => {
        const input = damageInput();
        input.value = value;
        input.dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    /** The damage buff the last simulation was handed, as a ratio. */
    const simmedDamage = () =>
        sim.calls.at(-1)?.labyrinthCombatBuffs?.find((buff) => buff.typeHrid === '/buff_types/damage')?.ratioBoost ?? 0;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        sim.calls = [];
        storage.written = {};
        game.characterInfo = { labyrinthCombatDamageLevel: 3, labyrinthTorchCap: 400, labyrinthCooldownHours: 72 };
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: {} }];

        ui.buildPanel();
        await settle();
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
    });

    afterEach(() => {
        ui.destroy();
        game.characterInfo = null;
        game.players = [];
    });

    test('upgrades the game sends no level for show what they come to, not 0 of 12', () => {
        openSection();
        const text = ui.panel.querySelector('#mwi-labsim-buffs-body').textContent.replace(/\s+/g, ' ');

        expect(text).toContain('Entry every 72h');
        expect(text).toContain('Torch cap 400');
        // Not in this payload: unknown, never a zero
        expect(text).toContain('Shroud cap —');
        expect(text).not.toContain('Torch 0/12');
    });

    test('with nothing chosen, the sim runs on what the character owns', async () => {
        await ui._onSimulate();

        expect(simmedDamage()).toBeCloseTo(0.03, 10);
    });

    test('a level typed into the section is the level the sim runs at', async () => {
        openSection();
        setDamage(8);

        await ui._onSimulate();

        expect(simmedDamage()).toBeCloseTo(0.08, 10);
    });

    test('and the Upgrade tab’s sims run under it too, not only the Configure one', async () => {
        openSection();
        setDamage(8);
        ui._switchTab('upgrade');

        await ui._onUpgradeAnalyze();

        expect(sim.calls.length).toBeGreaterThan(0);
        expect(simmedDamage()).toBeCloseTo(0.08, 10);
    });

    test('the section only offers the four the combat engine reads', () => {
        openSection();

        expect(damageInput()).not.toBeNull();
        expect(ui.panel.querySelector('[data-lab-token-buff="labyrinthCastSpeedLevel"]')).not.toBeNull();
        // The skilling and utility tokens move numbers no fight simulation has,
        // so they stay a readout rather than becoming an inert box
        expect(ui.panel.querySelector('[data-lab-token-buff="labyrinthExperienceLevel"]')).toBeNull();
        expect(ui.panel.querySelector('#mwi-labsim-buffs-body').textContent).toContain('Torch');
    });

    test('each box opens on the live level rather than on nothing', () => {
        openSection();

        expect(damageInput().value).toBe('3');
    });

    test('a chosen level says so on the collapsed header, where it cannot be missed', () => {
        openSection();
        setDamage(8);
        openSection();

        expect(ui.panel.querySelector('#mwi-labsim-buffs-note').textContent).toBe('simulating Damage 3→8');
    });

    test('and a level put back to what is owned stops claiming a difference', () => {
        openSection();
        setDamage(8);
        setDamage(3);

        expect(ui.panel.querySelector('#mwi-labsim-buffs-note').textContent).toBe('');
    });

    test('Reset to live drops every chosen level at once', async () => {
        openSection();
        setDamage(8);
        ui.panel.querySelector('#mwi-labsim-buffs-reset').click();

        await ui._onSimulate();

        expect(simmedDamage()).toBeCloseTo(0.03, 10);
        expect(ui.panel.querySelector('#mwi-labsim-buffs-note').textContent).toBe('');
    });

    test('the choice is remembered per character, beside the rest of this tab', async () => {
        openSection();
        setDamage(8);
        await settle();

        expect(storage.written.labSimTokenBuffLevels_me).toEqual({ labyrinthCombatDamageLevel: 8 });
    });

    test('and the Token Upgrades rows step up from the level being simulated', async () => {
        openSection();
        setDamage(8);
        ui._switchTab('upgrade');
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            box.checked = box.getAttribute('data-lab-upgrade-dimension') === 'labyrinth_buff';
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
        }

        await ui._onUpgradeAnalyze();

        // Not Lv3→4: the sims already ran at 8, so pricing the fourth level
        // would be charging for a purchase the whole table has assumed
        const results = ui.panel.querySelector('#mwi-labsim-upgrade-results').textContent;
        expect(results).toContain('Combat Damage Lv8→9');
        expect(results).not.toContain('Combat Damage Lv3→4');
    });

    test('a token turned off is a choice, not a blank', async () => {
        openSection();
        setDamage(0);

        await ui._onSimulate();

        expect(simmedDamage()).toBe(0);
        expect(ui.panel.querySelector('#mwi-labsim-buffs-note').textContent).toBe('simulating Damage 3→0');
    });
});

/**
 * `_restoreTokenBuffLevels` has no ownership check on the value it reads back:
 * the read is always scoped to whoever asked (`readScoped` fixes the key
 * before its first await), but the *adoption* into `this._tokenBuffOverrides`
 * and the render that follows happen unconditionally. A storage stall (the
 * read watchdog retrying on a fresh connection) can let a departing
 * character's read resolve after the arriving character's own restore has
 * already run, adopting the departing character's typed-over levels into the
 * arriving character's panel.
 */
describe('a character switch mid-restore does not adopt the departing character’s token levels', () => {
    beforeEach(() => {
        geometry.saved = null;
        geometry.wasOpen = false;
        storage.written = {};
        storage.values = {};
        storage.pending = {};
        game.characterId = 'me';
        game.characterInfo = { labyrinthCombatDamageLevel: 3 };
    });

    afterEach(() => {
        storage.pending = {};
        ui.destroy();
        game.characterId = 'me';
        game.characterInfo = null;
    });

    test('a read that resolves after the switch is not adopted, and does not render', async () => {
        ui.buildPanel();
        await settle();
        // Open the section so a wrongful render would actually show up
        ui.panel.querySelector('#mwi-labsim-buffs-header').click();
        const bodyBefore = ui.panel.querySelector('#mwi-labsim-buffs-body').innerHTML;

        let resolveRead;
        storage.pending['labSimTokenBuffLevels_me'] = new Promise((resolve) => {
            resolveRead = resolve;
        });
        const restore = ui._restoreTokenBuffLevels();

        // The switch: an arriving character's own restore has already claimed
        // `this` by the time this stale read comes back
        game.characterId = 'alt';
        resolveRead({ labyrinthCombatDamageLevel: 8 });
        await restore;

        expect(ui._tokenBuffOverrides).toEqual({});
        expect(ui.panel.querySelector('#mwi-labsim-buffs-note').textContent).toBe('');
        expect(ui.panel.querySelector('#mwi-labsim-buffs-body').innerHTML).toBe(bodyBefore);
    });

    test('a level typed while the read is out is kept, not replaced by the older stored value', async () => {
        ui.buildPanel();
        await settle();
        let resolveRead;
        storage.pending['labSimTokenBuffLevels_me'] = new Promise((resolve) => {
            resolveRead = resolve;
        });
        const restore = ui._restoreTokenBuffLevels();

        // The edit lands (and is saved) before the pulled value comes back
        ui._tokenBuffOverrides = { labyrinthCombatDamageLevel: 9 };
        await ui._saveTokenBuffLevels();
        resolveRead({ labyrinthCombatDamageLevel: 8 });
        await restore;
        delete storage.pending['labSimTokenBuffLevels_me'];

        expect(ui._tokenBuffOverrides).toEqual({ labyrinthCombatDamageLevel: 9 });
        expect(storage.written['labSimTokenBuffLevels_me']).toEqual({ labyrinthCombatDamageLevel: 9 });
    });

    test('a same-character restore still adopts the stored levels', async () => {
        storage.values['labSimTokenBuffLevels_me'] = { labyrinthCombatDamageLevel: 8 };

        ui.buildPanel();
        await settle();
        ui.panel.querySelector('#mwi-labsim-buffs-header').click();

        expect(ui._tokenBuffOverrides).toEqual({ labyrinthCombatDamageLevel: 8 });
        expect(ui.panel.querySelector('[data-lab-token-buff="labyrinthCombatDamageLevel"]').value).toBe('8');
    });

    test('destroy() resets the typed-over token levels, not just the standing choice', async () => {
        ui.buildPanel();
        await settle();
        ui._tokenBuffOverrides = { labyrinthCombatDamageLevel: 8 };

        ui.destroy();

        expect(ui._tokenBuffOverrides).toEqual({});
    });
});

/**
 * Which abilities the target-levels grid offers.
 *
 * With Targets set to every fight, the grid listed one loadout's five abilities
 * — whichever loadout the Configure tab happened to be showing — and there was
 * no way to give a target to any ability in any of the other nine fights. The
 * grid belongs to the target scope, so it is built from the loadouts that scope
 * actually runs.
 */
describe('the ability target grid covers every fight it is being asked about', () => {
    const FIREBALL = '/abilities/fireball';
    const PRECISION = '/abilities/precision';
    const MAIM = '/abilities/maim';

    const openGrid = () => ui.panel.querySelector('#mwi-labsim-ability-targets-toggle').click();
    const grid = () => ui.panel.querySelector('#mwi-labsim-ability-targets');
    const offered = () => [...grid().querySelectorAll('[data-ability-target]')].map((i) => i.dataset.abilityTarget);
    const setScope = (value) => {
        const select = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        select.value = value;
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
    };

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/eye_watcher', name: 'Eye Watcher' },
        ];
        game.skipLevels = { '/monsters/mimic': 130, '/monsters/eye_watcher': 150 };
        game.abilityDetailMap = {
            [FIREBALL]: { name: 'Fireball' },
            [PRECISION]: { name: 'Precision' },
            [MAIM]: { name: 'Maim' },
        };
        // Two fights, two loadouts: one shared ability, one each
        game.loadoutByMonster = { '/monsters/mimic': 'fire', '/monsters/eye_watcher': 'sword' };
        game.loadoutNames = { fire: 'Fire Lab', sword: 'Sword Lab' };
        game.loadoutAbilities = {
            fire: [
                { hrid: FIREBALL, level: 48 },
                { hrid: PRECISION, level: 40 },
            ],
            sword: [
                { hrid: MAIM, level: 30 },
                { hrid: PRECISION, level: 44 },
            ],
        };
        // The Configure loadout, which is all the grid used to show
        game.editedDTOs = { p1: { abilities: [{ hrid: FIREBALL, level: 48 }] } };

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            box.checked = box.getAttribute('data-lab-upgrade-dimension') === 'ability_level';
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
    });

    afterEach(() => {
        ui.destroy();
        game.abilityDetailMap = {};
        game.loadoutByMonster = {};
        game.loadoutNames = {};
        game.loadoutAbilities = {};
        game.editedDTOs = null;
    });

    test('the Configure fight still offers its own loadout and nothing else', () => {
        openGrid();

        expect(offered()).toEqual([FIREBALL]);
    });

    test('every fight offers the union across their loadouts', () => {
        setScope('all');
        openGrid();

        expect(offered().sort()).toEqual([FIREBALL, MAIM, PRECISION].sort());
    });

    test('an ability two loadouts both cast appears once', () => {
        setScope('all');
        openGrid();

        expect(offered().filter((hrid) => hrid === PRECISION)).toHaveLength(1);
    });

    test('and is labelled with the loadouts holding it, when they are not all of them', () => {
        setScope('all');
        openGrid();

        expect(grid().textContent).toContain('Fireball (48) [Fire Lab]');
        expect(grid().textContent).toContain('Maim (30) [Sword Lab]');
        // Cast by both, so a label would be noise — and its two levels are said
        // as the range they are
        expect(grid().textContent).toContain('Precision (40–44)');
        expect(grid().textContent).not.toContain('Precision (40–44) [');
    });

    test('Next multiple of: the single-fight grid prefills the next multiple, and the several-fight scope keeps the mode', () => {
        const levelType = ui.panel.querySelector('#mwi-labsim-upgrade-level-type');
        expect([...levelType.options].map((o) => o.value)).toContain('next_multiple');
        levelType.value = 'next_multiple';
        levelType.dispatchEvent(new window.Event('change', { bubbles: true }));
        const levelBox = ui.panel.querySelector('#mwi-labsim-upgrade-target-level');
        expect(levelBox.placeholder).toBe('5');

        openGrid();
        // Fireball 48 -> 50
        expect(grid().querySelector(`[data-ability-target="${FIREBALL}"]`).value).toBe('50');

        // Several fights: every loadout holds the same character-wide levels, so the mode stays
        setScope('all');
        expect(levelType.disabled).toBe(false);
        expect(levelType.value).toBe('next_multiple');
    });

    test('the target opens off the highest level it is held at, so the boost is a boost everywhere', () => {
        setScope('all');
        openGrid();

        const precision = grid().querySelector(`[data-ability-target="${PRECISION}"]`);
        expect(precision.value).toBe('49');
    });

    test('Target Lv opens every box at the typed level, not that many levels past the current one', () => {
        setScope('all');
        const levelType = ui.panel.querySelector('#mwi-labsim-upgrade-level-type');
        levelType.value = 'target';
        levelType.dispatchEvent(new window.Event('change', { bubbles: true }));
        ui.panel.querySelector('#mwi-labsim-upgrade-target-level').value = '60';
        openGrid();

        expect(grid().querySelector(`[data-ability-target="${PRECISION}"]`).value).toBe('60');
    });

    test('a chosen subset covers only the loadouts it ticked', () => {
        setScope('selected');
        // The Eye Watcher alone, which is the sword loadout alone
        const watcher = ui.panel.querySelector('[data-lab-target="/monsters/eye_watcher"]');
        watcher.checked = true;
        watcher.dispatchEvent(new window.Event('change', { bubbles: true }));
        openGrid();

        expect(offered().sort()).toEqual([MAIM, PRECISION].sort());
        // One loadout in the set, so its abilities are all shared and unlabelled
        expect(grid().textContent).not.toContain('[Sword Lab]');
    });

    test('widening the scope while the grid is open widens the grid', () => {
        openGrid();
        expect(offered()).toEqual([FIREBALL]);

        setScope('all');

        expect(offered().sort()).toEqual([FIREBALL, MAIM, PRECISION].sort());
    });

    test('and a target already typed survives that rebuild', () => {
        setScope('all');
        openGrid();
        const fireball = grid().querySelector(`[data-ability-target="${FIREBALL}"]`);
        fireball.value = '77';

        setScope('selected');
        const mimic = ui.panel.querySelector('[data-lab-target="/monsters/mimic"]');
        mimic.checked = true;
        mimic.dispatchEvent(new window.Event('change', { bubbles: true }));

        expect(grid().querySelector(`[data-ability-target="${FIREBALL}"]`).value).toBe('77');
    });

    test('what the grid holds is what the analysis is handed, keyed by ability', () => {
        setScope('all');
        openGrid();

        expect(ui._getAbilityTargets('#mwi-labsim-ability-targets')).toMatchObject({
            [FIREBALL]: 53,
            [MAIM]: 35,
            [PRECISION]: 49,
        });
    });
});

/**
 * The Guild Shrine include used to carry a single Lv spinner while the House
 * include next to it had both a spinner and a per-room grid. Same complaint,
 * same answer: one absolute level across shrines sitting at different levels is
 * a no-op for the ones already past it.
 */
describe('guild shrine targets are asked for one shrine at a time', () => {
    const FORCE = '/guild_buffs/force_combat';
    const AEGIS = '/guild_buffs/aegis_combat';
    const RARITY = '/guild_buffs/rarity_skilling';

    const openGrid = () => ui.panel.querySelector('#mwi-labsim-shrine-targets-toggle').click();
    const grid = () => ui.panel.querySelector('#mwi-labsim-shrine-targets');
    const offered = () =>
        [...grid().querySelectorAll('[data-lab-shrine-target]')].map((i) => i.dataset.labShrineTarget);
    const costs = (top) => Object.fromEntries(Array.from({ length: top }, (_, i) => [i + 1, { guildTokenCost: 10 }]));

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.guildBuffDetailMap = {
            [FORCE]: { shrineHrid: '/guild_shrines/force', isCombat: true, levelCosts: costs(20) },
            [AEGIS]: { shrineHrid: '/guild_shrines/aegis', isCombat: true, levelCosts: costs(8) },
            // Skilling shrines cannot move a win rate, which is all this tab ranks
            [RARITY]: { shrineHrid: '/guild_shrines/rarity', isCombat: false, levelCosts: costs(20) },
        };
        game.editedDTOs = { p1: { guildShrineLevels: { [FORCE]: 4, [AEGIS]: 8 } } };

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            box.checked = box.getAttribute('data-lab-upgrade-dimension') === 'guild_shrine';
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
    });

    afterEach(() => {
        ui.destroy();
        game.guildBuffDetailMap = {};
        game.editedDTOs = null;
    });

    test('there is a Targets grid at all, the way the House include has one', () => {
        expect(ui.panel.querySelector('#mwi-labsim-shrine-targets-toggle')).not.toBeNull();
        expect(grid().style.display).toBe('none');
    });

    test('it lists each combat shrine with the level it is at', () => {
        openGrid();

        expect(offered().sort()).toEqual([AEGIS, FORCE].sort());
        expect(grid().textContent).toContain('Force (4)');
        expect(grid().textContent).toContain('Aegis (8)');
        expect(grid().textContent).not.toContain('Rarity');
    });

    test('and it states the combat sim grid’s contract: blank steps once, 0 skips', () => {
        openGrid();

        expect(grid().textContent).toContain('blank evaluates one level up');
        expect(grid().textContent).toContain('0 skips the shrine');
        expect(grid().textContent).toContain('used instead of the Lv box while open');
    });

    test('each box opens one level up, or at the Lv box when one was typed', () => {
        ui.panel.querySelector('#mwi-labsim-shrine-target-level').value = '9';
        openGrid();

        expect(grid().querySelector(`[data-lab-shrine-target="${FORCE}"]`).value).toBe('9');
    });

    test('a shrine at its own cap is offered nothing to buy', () => {
        openGrid();
        const aegis = grid().querySelector(`[data-lab-shrine-target="${AEGIS}"]`);

        expect(aegis.value).toBe('');
        expect(aegis.disabled).toBe(true);
    });

    test('nothing is capped past twenty, whatever the cost table runs to', () => {
        openGrid();

        expect(grid().querySelector(`[data-lab-shrine-target="${FORCE}"]`).getAttribute('max')).toBe('20');
    });

    test('the Lv box and the clamps follow the ceiling the game reports once it has loaded', () => {
        const box = ui.panel.querySelector('#mwi-labsim-shrine-target-level');
        expect(box.max).toBe('20');
        try {
            game.guildShrineDetailMap = { '/guild_shrines/force': { maxLevel: 25 } };
            ui._onUpgradeSelectionChanged();
            expect(box.max).toBe('25');
            box.value = '30';
            expect(ui._getShrineTargetLevel()).toBe(25);
        } finally {
            game.guildShrineDetailMap = undefined;
        }
        box.value = '30';
        expect(ui._getShrineTargetLevel()).toBe(20);
    });

    test('a closed grid is not a set of targets — the Lv box still governs', () => {
        expect(ui._getShrineTargets()).toBeNull();
    });

    test('an open one is read per shrine, clamped at twenty', () => {
        openGrid();
        grid().querySelector(`[data-lab-shrine-target="${FORCE}"]`).value = '40';

        expect(ui._getShrineTargets()).toEqual({ [FORCE]: 20 });
    });

    // The combat sim's grid moved to "blank = one level up, 0 = skip" in
    // 227f26b9 and this one stayed on the old reading, so two grids in the same
    // panel family disagreed about what an empty box meant — clearing one here
    // dropped the shrine instead of stepping it once.
    test('a box emptied by hand asks for one level up, not a skip', () => {
        openGrid();
        grid().querySelector(`[data-lab-shrine-target="${FORCE}"]`).value = '';

        expect(ui._getShrineTargets()).toEqual({ [FORCE]: -1 });
    });

    test('an explicit 0 is what drops the shrine now', () => {
        openGrid();
        grid().querySelector(`[data-lab-shrine-target="${FORCE}"]`).value = '0';

        expect(ui._getShrineTargets()).toEqual({ [FORCE]: 0 });
    });

    test('the boxes accept a 0, which the number input used to refuse', () => {
        openGrid();

        expect(grid().querySelector(`[data-lab-shrine-target="${FORCE}"]`).getAttribute('min')).toBe('0');
    });

    test('a shrine already at its cap stays out of the map rather than sending -1', () => {
        openGrid();

        expect(ui._getShrineTargets()).not.toHaveProperty(AEGIS);
    });

    test('the advisor honours both readings from this grid', () => {
        const dto = { equipment: {}, guildShrineLevels: { [FORCE]: 4, [AEGIS]: 2 } };
        const candidates = ui._extraDimensionCandidates(
            ['guild_shrine'],
            dto,
            { itemDetailMap: {} },
            {
                // Blank on Force, zeroed on Aegis
                guildShrineTargets: { [FORCE]: -1, [AEGIS]: 0 },
            }
        );

        expect(Object.fromEntries(candidates.map((candidate) => [candidate.buffHrid, candidate.upgradeLevel]))).toEqual(
            { [FORCE]: 5 }
        );
    });

    test('the map reaches the candidate generator, one level per shrine', () => {
        const dto = { equipment: {}, guildShrineLevels: { [FORCE]: 4, [AEGIS]: 2 } };
        const candidates = ui._extraDimensionCandidates(
            ['guild_shrine'],
            dto,
            { itemDetailMap: {} },
            {
                guildShrineTargets: { [FORCE]: 9, [AEGIS]: 5 },
            }
        );

        expect(Object.fromEntries(candidates.map((candidate) => [candidate.buffHrid, candidate.upgradeLevel]))).toEqual(
            { [FORCE]: 9, [AEGIS]: 5 }
        );
    });

    test('and a shrine the map leaves out is not bought at the Lv box’s level instead', () => {
        const dto = { equipment: {}, guildShrineLevels: { [FORCE]: 4, [AEGIS]: 2 } };
        const candidates = ui._extraDimensionCandidates(
            ['guild_shrine'],
            dto,
            { itemDetailMap: {} },
            {
                guildShrineTargetLevel: 7,
                guildShrineTargets: { [AEGIS]: 5 },
            }
        );

        expect(candidates.map((candidate) => candidate.buffHrid)).toEqual([AEGIS]);
    });
});

/**
 * The Guild Shrine chip's "Guild-allowed only" checkbox — Lab Sim's port of
 * the Combat Simulator's Upgrade tab option of the same name. Lab Sim never
 * set `guildShrineCapToGuild` before this, so every ranked shrine level was
 * one the guild might not be able to sell; the checkbox defaults on because a
 * level nobody can buy is not an upgrade.
 *
 * `runLabyrinthUpgradeAnalysis` and `runLabyrinthAllFightsAnalysis` are real
 * (this file never mocks `upgrade-advisor.js`), so their `params` argument is
 * captured with a spy rather than inspected through a stand-in — the same
 * object the real advisor entry point receives.
 */
describe('the guild shrine guild-allowed cap', () => {
    const checkOnlyShrine = () => {
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            box.checked = box.getAttribute('data-lab-upgrade-dimension') === 'guild_shrine';
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
    };
    const capBox = () => ui.panel.querySelector('#mwi-labsim-shrine-cap-guild');

    let singleSpy;
    let allSpy;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/eye_watcher', name: 'Eye Watcher' },
        ];
        game.skipLevels = { '/monsters/mimic': 130, '/monsters/eye_watcher': 150 };
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], guildShrineLevels: {} }];

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        await ui._restoreUpgradeSelection();
        ui.panel.querySelector('#mwi-labsim-level-source').value = 'configure';

        // Stand in for the real analyses so a single Analyze click resolves
        // immediately with nothing to simulate — the params handed to them are
        // what this suite is about, not a full run's results
        singleSpy = vi
            .spyOn(upgradeAdvisor, 'runLabyrinthUpgradeAnalysis')
            .mockResolvedValue({ baseline: null, results: [] });
        allSpy = vi
            .spyOn(upgradeAdvisor, 'runLabyrinthAllFightsAnalysis')
            .mockResolvedValue({ baseline: null, results: [] });
    });

    afterEach(() => {
        singleSpy.mockRestore();
        allSpy.mockRestore();
        game.players = [];
        ui.destroy();
    });

    test('renders in the shrine group, checked by default', () => {
        expect(ui.panel.querySelector('[data-lab-mode-options="guild_shrine"]').contains(capBox())).toBe(true);
        expect(capBox().checked).toBe(true);
    });

    test('reaches the single-fight analysis as guildShrineCapToGuild, both ways', async () => {
        checkOnlyShrine();

        await ui._onUpgradeAnalyze();
        expect(singleSpy).toHaveBeenCalledTimes(1);
        expect(singleSpy.mock.calls[0][0].guildShrineCapToGuild).toBe(true);

        capBox().checked = false;
        capBox().dispatchEvent(new window.Event('change', { bubbles: true }));

        await ui._onUpgradeAnalyze();
        expect(singleSpy).toHaveBeenCalledTimes(2);
        expect(singleSpy.mock.calls[1][0].guildShrineCapToGuild).toBe(false);
    });

    test('reaches the single-fight analysis’s extraCandidates options too', async () => {
        // A multi-set selection (guild_shrine plus a second set) routes
        // guild_shrine through `_extraDimensionCandidates` instead of the
        // analysis's own mode, since a single-fight analysis only generates
        // from one mode directly
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            const dim = box.getAttribute('data-lab-upgrade-dimension');
            box.checked = dim === 'guild_shrine' || dim === 'combat_level';
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
        }

        await ui._onUpgradeAnalyze();

        expect(singleSpy.mock.calls[0][0].extraCandidates).toBeDefined();
    });

    test('reaches the all-fights analysis as guildShrineCapToGuild, both ways', async () => {
        checkOnlyShrine();
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        scope.value = 'all';
        scope.dispatchEvent(new window.Event('change', { bubbles: true }));

        await ui._onUpgradeAnalyze();
        expect(allSpy).toHaveBeenCalledTimes(1);
        expect(allSpy.mock.calls[0][0].guildShrineCapToGuild).toBe(true);

        capBox().checked = false;
        capBox().dispatchEvent(new window.Event('change', { bubbles: true }));

        await ui._onUpgradeAnalyze();
        expect(allSpy).toHaveBeenCalledTimes(2);
        expect(allSpy.mock.calls[1][0].guildShrineCapToGuild).toBe(false);
    });

    test('and the shrine set being off leaves the flag off too', async () => {
        // Every dimension unchecked — guild_shrine never selected, so the
        // gate that reads guildShrineTargetLevel at the same spot reads this
        // false regardless of the box's own state
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            box.checked = false;
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
        // The panel refuses an empty selection, so give it one set that is not
        // guild_shrine
        ui.panel.querySelector('[data-lab-upgrade-dimension="combat_level"]').checked = true;
        ui.panel
            .querySelector('[data-lab-upgrade-dimension="combat_level"]')
            .dispatchEvent(new window.Event('change', { bubbles: true }));

        await ui._onUpgradeAnalyze();

        expect(singleSpy.mock.calls[0][0].guildShrineCapToGuild).toBe(false);
    });

    test('reaches generateCandidates via _extraDimensionCandidates, both ways', () => {
        const generateSpy = vi.spyOn(upgradeAdvisor, 'generateCandidates');
        try {
            ui._extraDimensionCandidates(
                ['guild_shrine'],
                { equipment: {}, guildShrineLevels: {} },
                { itemDetailMap: {} },
                {
                    guildShrineCapToGuild: true,
                }
            );
            expect(generateSpy.mock.calls[0][12].guildShrineCapToGuild).toBe(true);

            ui._extraDimensionCandidates(
                ['guild_shrine'],
                { equipment: {}, guildShrineLevels: {} },
                { itemDetailMap: {} },
                {
                    guildShrineCapToGuild: false,
                }
            );
            expect(generateSpy.mock.calls[1][12].guildShrineCapToGuild).toBe(false);
        } finally {
            generateSpy.mockRestore();
        }
    });

    test('a party member’s extra sets are generated as theirs, not the live character’s', () => {
        // The analysis's own mode reads isSelf; the extra sets went without it, so a party member's ability
        // swaps were levelled from the live character's books
        const generateSpy = vi.spyOn(upgradeAdvisor, 'generateCandidates');
        try {
            ui._extraDimensionCandidates(
                ['ability_swap'],
                { equipment: {}, abilities: [] },
                { itemDetailMap: {} },
                {
                    isSelf: false,
                }
            );
            expect(generateSpy.mock.calls[0][12].isSelf).toBe(false);
            ui._extraDimensionCandidates(['ability_swap'], { equipment: {}, abilities: [] }, { itemDetailMap: {} });
            expect(generateSpy.mock.calls[1][12].isSelf).toBe(true);
        } finally {
            generateSpy.mockRestore();
        }
    });

    test('unchecking it persists, and a fresh panel restores it unchecked', async () => {
        capBox().checked = false;
        capBox().dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();

        expect(storage.written['labSimShrineCapToGuild_me']).toBe(false);

        // A fresh panel, the way a reload would build one
        storage.values = { ...storage.written };
        ui.destroy();
        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');

        expect(capBox().checked).toBe(false);
    });

    test('with no saved value, a fresh panel restores it checked — the default-on guarantee', async () => {
        storage.values = {};
        storage.written = {};
        ui.destroy();
        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');

        expect(capBox().checked).toBe(true);
    });
});

describe('remembered-run banner', () => {
    test('names the character when meta is present', () => {
        const html = ui._restoredUpgradeNote(null, { characterName: 'Millennium44' });
        expect(html).toContain('Showing results remembered from a previous session — Millennium44.');
    });

    test('renders the legacy sentence for a payload saved before the name was stored', () => {
        const html = ui._restoredUpgradeNote(null, null);
        expect(html).toContain(
            'Showing results remembered from a previous session. Run a new analysis to refresh them.'
        );
        expect(html).not.toContain('—');
    });

    test('says when the remembered costs were priced at another pricing mode', () => {
        const before = config.getPricingModeDisplayLabel;
        config.getPricingModeDisplayLabel = () => 'Buy: Bid / Sell: Ask';
        try {
            const html = ui._restoredUpgradeNote(null, { characterName: 'M', pricingLabel: 'Buy: Ask / Sell: Bid' });
            expect(html).toContain(
                'Costs were priced at Buy: Ask / Sell: Bid; prices are now set to Buy: Bid / Sell: Ask.'
            );
            const same = ui._restoredUpgradeNote(null, { characterName: 'M', pricingLabel: 'Buy: Bid / Sell: Ask' });
            expect(same).not.toContain('Costs were priced at');
        } finally {
            config.getPricingModeDisplayLabel = before;
        }
    });

    test('escapes markup in the character name', () => {
        const html = ui._restoredUpgradeNote(null, { characterName: '<img src=x>' });
        expect(html).not.toContain('<img');
        expect(html).toContain('&lt;img src=x&gt;');
    });
});

describe('the lab Gold/1% table when a swap costs nothing, or pays', () => {
    /** Four gold rows whose only difference is what they cost. */
    const priced = () => ({
        baseline: { winRate: 0.4962 },
        results: [
            {
                candidate: { type: 'tier', description: 'Cheap real upgrade' },
                costType: 'gold',
                cost: 2_000_000,
                winRate: 0.52,
                winRateDelta: 0.02,
                metricType: 'winRate',
                costDetail: null,
            },
            {
                candidate: { type: 'cross_slot', description: 'Cursed Bow +7 → Sundering Crossbow +7' },
                costType: 'gold',
                cost: -17_700_000,
                winRate: 0.5462,
                winRateDelta: 0.05,
                metricType: 'winRate',
                costDetail: null,
            },
            {
                candidate: { type: 'tier', description: 'Feeble refund swap' },
                costType: 'gold',
                cost: -1_000_000,
                winRate: 0.4967,
                winRateDelta: 0.0005,
                metricType: 'winRate',
                costDetail: null,
            },
            {
                candidate: { type: 'drink', description: 'Free upgrade that helps' },
                costType: 'gold',
                cost: 0,
                winRate: 0.5062,
                winRateDelta: 0.01,
                metricType: 'winRate',
                costDetail: null,
            },
            {
                candidate: { type: 'combat_level', description: 'Attack Lv90 → Lv91' },
                costType: 'gold',
                cost: null,
                winRate: 0.5162,
                winRateDelta: 0.02,
                metricType: 'winRate',
                costDetail: null,
            },
        ],
    });

    let host;
    let container;

    /** Where a named gold row sits in the table, by the order it was drawn. */
    const goldOrder = () => {
        const names = [...container.querySelectorAll('tr[data-gold-row]')].map((tr) =>
            tr.querySelector('td').textContent.trim()
        );
        return {
            indexOf: (name) => names.findIndex((text) => text.includes(name)),
            last: names.at(-1) || '',
            length: names.length,
        };
    };
    /** One gold row's cells, found by the name in its first column. */
    const goldRow = (name) => {
        const tr = [...container.querySelectorAll('tr[data-gold-row]')].find((row) =>
            row.querySelector('td').textContent.includes(name)
        );
        return [...tr.querySelectorAll('td')].map((td) => td.textContent.trim());
    };

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [];
        game.skipLevels = {};
        ui.buildPanel();
        await settle();

        host = document.createElement('div');
        container = document.createElement('div');
        host.appendChild(container);
        document.body.appendChild(host);
    });

    afterEach(() => {
        host.remove();
        ui.destroy();
    });

    test('the biggest credit leads, and the feeblest refund does not jump it', () => {
        // `cost / delta` on a credit makes the row that barely helps the most
        // negative: 1M back for a twentieth of a point reads as −20M/%, ahead of
        // 17.7M back for five points at −3.5M/%
        ui._renderUpgradeResults(priced(), container);

        const order = goldOrder();
        expect(order.indexOf('Cursed Bow +7 → Sundering Crossbow +7')).toBeLessThan(
            order.indexOf('Feeble refund swap')
        );
    });

    test('and both of them lead the things that actually cost money', () => {
        ui._renderUpgradeResults(priced(), container);

        const order = goldOrder();
        expect(order.indexOf('Feeble refund swap')).toBeLessThan(order.indexOf('Free upgrade that helps'));
        expect(order.indexOf('Free upgrade that helps')).toBeLessThan(order.indexOf('Cheap real upgrade'));
    });

    test('a free upgrade that helps is not filed with the ones nobody could price', () => {
        // `cost ? cost / delta : Infinity` sent it to the bottom of the ascending
        // sort, below every purchase and beside the combat level
        ui._renderUpgradeResults(priced(), container);

        const order = goldOrder();
        expect(order.indexOf('Cheap real upgrade')).toBeLessThan(order.indexOf('Attack Lv90'));
        expect(order.last).toContain('Attack Lv90');
    });

    test('the cost cell says what the credit is instead of showing a negative price', () => {
        ui._renderUpgradeResults(priced(), container);

        expect(goldRow('Sundering Crossbow')[1]).toBe('+17.7M back');
        expect(goldRow('Free upgrade that helps')[1]).toBe('free');
        expect(goldRow('Attack Lv90')[1]).toBe('—');
    });

    test('and the value cell says it pays for itself rather than quoting gold per point', () => {
        ui._renderUpgradeResults(priced(), container);

        expect(goldRow('Sundering Crossbow')[4]).toBe('pays for itself');
        expect(goldRow('Free upgrade that helps')[4]).toBe('pays for itself');
        expect(goldRow('Cheap real upgrade')[4]).toBe('1.0M');
    });

    describe('and a large figure is printed short, with the whole number in the expanded row', () => {
        const detailOf = (name) => {
            const tr = [...container.querySelectorAll('tr[data-gold-row]')].find((row) =>
                row.querySelector('td').textContent.includes(name)
            );
            return container.querySelector(`[data-gold-detail="${tr.dataset.goldRow}"]`);
        };

        test('Cost and Gold/1% are short in the cells and exact in the detail', () => {
            ui._renderUpgradeResults(priced(), container);

            expect(goldRow('Cheap real upgrade')[1]).toBe('2.0M');
            const exact = detailOf('Cheap real upgrade').querySelector('[data-exact-figures]').textContent;
            expect(exact).toContain('Cost 2,000,000 coins');
            expect(exact).toContain('Gold/1% 1,000,000 coins');
        });

        test('a credit gives the sum handed back; free, unpriced and pays-for-itself rows give no exact figure', () => {
            ui._renderUpgradeResults(priced(), container);

            expect(detailOf('Sundering Crossbow').querySelector('[data-exact-figures]').textContent).toBe(
                'Exact: Handed back 17,700,000 coins'
            );
            expect(detailOf('Free upgrade that helps').querySelector('[data-exact-figures]')).toBeNull();
            expect(detailOf('Attack Lv90').querySelector('[data-exact-figures]')).toBeNull();
            expect(goldRow('Attack Lv90')[1]).toBe('—');
        });

        test('sorting by Cost still orders by the raw coins, not by the short text', () => {
            ui._renderUpgradeResults(priced(), container);
            // First click on a new column is descending: the dearest first, the unpriced row (Infinity) before it
            container.querySelector('th[data-sort-key="cost"]').click();
            expect(goldOrder().last).toContain('Sundering Crossbow');
            container.querySelector('th[data-sort-key="cost"]').click();
            expect(goldOrder().indexOf('Sundering Crossbow')).toBeLessThan(goldOrder().indexOf('Feeble refund swap'));
            expect(goldOrder().indexOf('Cheap real upgrade')).toBeGreaterThan(
                goldOrder().indexOf('Free upgrade that helps')
            );
        });
    });
});

describe('the budget plan when a pick pays for itself', () => {
    const fight = (i, winRate, applied = true) => ({
        monsterHrid: `/monsters/m${i}`,
        monsterName: `Monster ${i}`,
        loadoutName: 'Loadout',
        roomLevel: 100,
        winRate,
        winRateDelta: winRate - 0.5,
        applied,
        trials: 1000,
    });
    const analysis = () => ({
        baseline: {
            fights: [fight(0, 0.5), fight(1, 0.5)],
            runClearChance: 0.25,
            expectedAttempts: 4,
        },
        results: [
            {
                candidate: {
                    type: 'cross_slot',
                    slot: '/equipment_types/two_hand',
                    description: 'Cursed Bow +7 → Sundering Crossbow +7',
                },
                costType: 'gold',
                cost: -17_700_000,
                fights: [fight(0, 0.8), fight(1, 0.8)],
                appliedFights: 2,
                expectedAttempts: 2.5,
                attemptsDelta: -1.5,
                attemptsDeltaNoise: 0.1,
                significant: true,
                avgWinDelta: 0.3,
                attemptsSavedPerMillion: Infinity,
                costDetail: null,
            },
        ],
    });

    let host;
    let container;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [];
        game.skipLevels = {};
        ui.buildPanel();
        await settle();

        host = document.createElement('div');
        container = document.createElement('div');
        host.appendChild(container);
        document.body.appendChild(host);
        ui._allFightsBudget = 500_000_000;
        ui._allFightsBudgetText = '500m';
    });

    afterEach(() => {
        ui._allFightsBudget = 0;
        ui._allFightsBudgetText = '';
        host.remove();
        ui.destroy();
    });

    test.each(['table', 'cards'])('local item requirements stay visible in %s view', async (view) => {
        const dm = (await import('../../core/data-manager.js')).default;
        const details = vi.spyOn(dm, 'getItemDetails').mockReturnValue({
            name: 'Refined Boots',
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/defense', level: 95 }] },
        });
        const skills = vi.spyOn(dm, 'getSkills').mockReturnValue([{ skillHrid: '/skills/defense', level: 88 }]);
        const previousView = ui._viewChoices;
        try {
            ui._viewChoices = { wide: view, narrow: view };
            const result = analysis();
            result.results[0].candidate.upgradeHrid = '/items/lab_boots_refined';
            result.results[0].candidate.upgradeLevel = 12;
            ui._renderAllFightsResults(result, container);
            const warning = container.querySelector('[data-item-requirement-hrid]');
            expect(warning?.textContent).toBe('For you: Needs Defense 95 (you: 88)');
            expect(warning.closest('[style*="display:none"], [style*="display: none"]')).toBeNull();
        } finally {
            details.mockRestore();
            skills.mockRestore();
            ui._viewChoices = previousView;
        }
    });

    test('combined UI audit: all-fights redraw keeps current warning, icons and comparison setting', async () => {
        const dm = (await import('../../core/data-manager.js')).default;
        const details = vi.spyOn(dm, 'getItemDetails').mockImplementation((hrid) => ({
            name: hrid.split('/').pop(),
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/defense', level: 95 }] },
        }));
        const skills = vi.spyOn(dm, 'getSkills').mockReturnValue([{ skillHrid: '/skills/defense', level: 88 }]);
        let enabled = true;
        const setting = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'upgradeAdvisor_compareRoutes' ? enabled : fallback));
        const sprite = document.createElement('div');
        sprite.innerHTML = '<svg><use xlink:href="/static/media/items_sprite.test.svg#coin"></use></svg>';
        document.body.append(sprite);
        resetSpriteSheetCache();
        try {
            ui._viewChoices = { wide: 'table', narrow: 'table' };
            const result = analysis();
            result.results[0].candidate.upgradeHrid = '/items/new_ring';
            result.results[0].candidate.description = 'new_ring +9';
            result.results[0].cost = 1000;
            result.results[0].costDetail = {
                buys: [],
                credits: [],
                gross: 1000,
                net: 1000,
                sharedRoute: {
                    applied: false,
                    route: 'craft',
                    real: 900,
                    cash: 800,
                    reason: 'The craft is not known to be startable.',
                },
            };
            ui._renderAllFightsResults(result, container);
            expect(container.querySelector('[data-item-requirement-hrid]').textContent).toContain('you: 88');
            expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
            expect(container.textContent).toContain("Advisor's own quote");
            skills.mockReturnValue([{ skillHrid: '/skills/defense', level: 95 }]);
            const { refreshItemRequirementWarnings } = await import('../../utils/item-requirements.js');
            refreshItemRequirementWarnings(container);
            enabled = false;
            for (const view of ['cards', 'table', 'cards']) {
                ui._pickLabView(view);
                expect(container.querySelector('[data-item-requirement-hrid]').hidden).toBe(true);
                expect(container.textContent).not.toContain('you: 88');
                expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
                expect(container.textContent).not.toContain("Advisor's own quote");
            }
        } finally {
            details.mockRestore();
            skills.mockRestore();
            setting.mockRestore();
            sprite.remove();
            resetSpriteSheetCache();
        }
    });

    test('a typed budget of 0 still plans the refunding pick; an empty box shows nothing', () => {
        ui._allFightsBudget = 0;
        ui._allFightsBudgetText = '0';
        ui._renderAllFightsResults(analysis(), container);
        expect(container.querySelector('#mwi-labsim-budget').textContent).toContain('Cursed Bow +7');

        ui._allFightsBudgetText = '';
        ui._renderAllFightsResults(analysis(), container);
        const plan = container.querySelector('#mwi-labsim-budget');
        expect(plan.textContent).not.toContain('Cursed Bow +7');
        expect(plan.textContent).not.toContain('Nothing in the list');
    });

    test('the shopping list says what the swap hands back, not a negative price', () => {
        // formatKMB of a negative reads as a price of −17.7M in a column of
        // prices; the table above the plan already says '+17.7M back'
        ui._renderAllFightsResults(analysis(), container);

        const plan = container.querySelector('#mwi-labsim-budget');
        expect(plan.textContent).toContain('Cursed Bow +7');
        expect(plan.textContent).toContain('+17.7M back');
        expect(plan.textContent).not.toContain('-17.7M');
    });

    test('the all-fights row opens to the exact sum, and the token section is short with exact tokens', () => {
        const data = analysis();
        data.results[0].cost = 5_190_259_500;
        data.results[0].attemptsSavedPerMillion = 0.3;
        data.results.push({
            ...data.results[0],
            candidate: { type: 'token', description: 'Big token level' },
            costType: 'token',
            cost: null,
            tokenCost: 12_500,
            attemptsSavedPerHundredTokens: 0.01,
        });
        ui._renderAllFightsResults(data, container);

        const row = container.querySelector('tr[data-allfights-row="0"]');
        expect(row.textContent).toContain('5.2B');
        expect(row.textContent).not.toContain('5,190,259,500');
        expect(container.querySelector('[data-allfights-detail="0"] [data-exact-figures]').textContent).toBe(
            'Exact: Cost 5,190,259,500 coins'
        );
        const token = container.querySelector('tr[data-allfights-token-row="0"]');
        expect(token.textContent).toContain('12.5K');
        expect(container.querySelector('[data-allfights-token-detail="0"]').textContent).toContain(
            'Tokens 12,500 tokens'
        );
    });

    describe('the per-fight lines of an expanded row', () => {
        const mk = (name, before, after, applied = true) => ({
            base: { ...fight(0, before), monsterName: name },
            fight: {
                ...fight(0, after),
                monsterName: name,
                roomLevel: 281,
                loadoutName: 'Melee - Stab Lab',
                winRateDelta: after - before,
                applied,
            },
        });
        const detailOf = (specs, rowExtra = {}) => {
            const data = analysis();
            data.baseline.fights = specs.map((s) => s.base);
            data.results[0] = {
                ...data.results[0],
                fights: specs.map((s) => s.fight),
                ...rowExtra,
            };
            ui._renderAllFightsResults(data, container);
            const detail = container.querySelector('[data-allfights-detail="0"]');
            return { detail, text: detail.textContent.replace(/\s+/g, ' ') };
        };

        test('changed fights come biggest gain first with losses last, in points and tries', () => {
            const { detail, text } = detailOf([
                mk('Loser', 0.4, 0.35),
                mk('Mantis', 0.057, 0.065),
                mk('Scorpion', 0, 0.0053),
                mk('Big', 0.2, 0.5),
            ]);
            expect(detail.textContent).not.toContain('could not be drawn');
            const order = ['Big', 'Mantis', 'Scorpion', 'Loser'].map((n) => text.indexOf(n));
            expect([...order].sort((a, b) => a - b)).toEqual(order);
            expect(text).toContain('5.7% → 6.5% +0.8 pts · 18 → 15 tries');
            expect(text).toContain('0.0% → 0.5% +0.5 pts · never won → 189 tries');
            expect(text).toContain('20.0% → 50.0% +30.0 pts · 5.0 → 2.0 tries');
            expect(text).toContain('-5.0 pts');
            expect(text).not.toContain('1000');
            expect(text).not.toContain('Unchanged');
        });

        test('a fight that falls to the floor ends in never won', () => {
            const { text } = detailOf([mk('Fell', 0.3, 0)]);
            expect(text).toContain('30.0% → 0.0% -30.0 pts · 3.3 → never won');
        });

        test('unchanged fights collapse to one short-named line with a shared status in the parenthesis', () => {
            const { detail, text } = detailOf([mk('A', 0, 0), mk('B', 0, 0.0001), mk('C', 0, 0)]);
            expect(detail.querySelectorAll('[data-fights-unchanged]').length).toBe(1);
            expect(text).toContain('Unchanged in 3 fights (never won): A, B, C');
            expect(text).not.toContain('Lv 281');
        });

        test('mixed unchanged fights list each rate, and a lone one is singular', () => {
            const mixed = detailOf([mk('Siren', 0.319, 0.319), mk('Dryad', 0, 0), mk('Mimic', 0.373, 0.373)]).text;
            expect(mixed).toContain('Unchanged in 3 fights: Siren 31.9%, Dryad never won, Mimic 37.3%');
            expect(detailOf([mk('Siren', 0.319, 0.319)]).text).toContain('Unchanged in 1 fight: Siren 31.9%');
        });

        test('the live case: seven fights not in the loadout with differing rates, three barely moved', () => {
            const skipped = [
                ['Shadow Archer', 0.317],
                ['Pyre Hunter', 0.321],
                ['Frost Sniper', 0.312],
                ['Giant Scorpion', 0.32],
                ['Giant Mantis', 0.324],
                ['Cyclops', 0.319],
                ['Mimic', 0.373],
            ].map(([n, r]) => mk(n, r, r, false));
            const { text } = detailOf(
                [...skipped, mk('Siren', 0.319, 0.32), mk('Salamander', 0.326, 0.328), mk('Dryad', 0.324, 0.326)],
                { significant: false }
            );
            expect(text).toContain(
                'Unchanged in 7 fights (not in this loadout): Shadow Archer 31.7%, Pyre Hunter 32.1%, Frost Sniper 31.2%, ' +
                    'Giant Scorpion 32.0%, Giant Mantis 32.4%, Cyclops 31.9%, Mimic 37.3%'
            );
        });

        test('a fight not in the loadout beside never-won ones is marked and keeps its rate', () => {
            const { text } = detailOf([mk('Cyclops', 0.319, 0.319, false), mk('Dryad', 0, 0), mk('Big', 0.2, 0.5)]);
            expect(text).toContain('Unchanged in 2 fights: Cyclops (not in this loadout) 31.9%, Dryad never won');
        });
    });

    describe('the expanded row explains its Cost cell', () => {
        const LEGS = '/items/anchorbound_plate_legs';
        const rowWith = (candidate, cost, costDetail, extra = {}) => {
            const data = analysis();
            data.results = [
                {
                    ...data.results[0],
                    candidate: { description: 'Test row', ...candidate },
                    cost,
                    costDetail,
                    ...extra,
                },
            ];
            return data;
        };
        const detailText = (data) => {
            ui._renderAllFightsResults(data, container);
            const detail = container.querySelector('[data-allfights-detail="0"]');
            return detail.textContent.replace(/\s+/g, ' ');
        };
        const enhancement = { type: 'enhancement', currentHrid: LEGS, currentLevel: 7, upgradeLevel: 10 };

        test('a house level is a construction bill, never "nothing to buy"', () => {
            const breakdown = {
                buys: [],
                credits: [],
                gross: 45_000_000,
                credit: 0,
                net: 45_000_000,
                unpriced: [],
                source: 'craft',
            };
            const house = { type: 'house', roomHrid: '/house_rooms/archery_range', currentLevel: 3, upgradeLevel: 4 };
            const text = detailText(rowWith(house, 45_000_000, breakdown));
            expect(text).toContain('House construction: coins and materials at market buy prices = 45.0M.');
            expect(text).not.toMatch(/nothing to buy/i);
            // Any other row with an empty buy list stays neutral rather than claiming nothing is bought
            const other = detailText(rowWith({ type: 'drink' }, 45_000_000, breakdown));
            expect(other).toContain('Cost 45.0M.');
            expect(other).not.toMatch(/nothing to buy/i);
        });

        test('an enhancement path names the levels, the basis and the rates, and its total is the Cost cell', () => {
            const text = detailText(
                rowWith({ ...enhancement, slot: '/equipment_types/legs' }, 208_080_000, {
                    buys: [],
                    credits: [],
                    gross: 208_080_000,
                    credit: 0,
                    net: 208_080_000,
                    unpriced: [],
                    creditApplied: false,
                    source: 'sim',
                    enhanceSource: { label: 'Pro', detail: 'the shipped professional kit' },
                    enhancementPath: true,
                    targetAsk: null,
                })
            );
            expect(text).toContain('Exact: Cost 208,080,000 coins');
            expect(text).toContain('Enhanced, estimate: +7 → +10 = 208.1M.');
            expect(text).not.toContain('Cost basis');
            expect(text).not.toContain('Total');
            expect(text).not.toContain('could not be drawn');
            const line = container.querySelector('[data-cost-explanation] div');
            expect(line.getAttribute('title')).toContain('simulated');
            expect(line.getAttribute('title')).toContain('Enhance rates: Pro');
        });

        test('an enhancement on a held copy says which copy it enhances', () => {
            const text = detailText(
                rowWith(enhancement, 90_000_000, {
                    buys: [],
                    credits: [],
                    gross: 90_000_000,
                    credit: 0,
                    net: 90_000_000,
                    unpriced: [],
                    source: 'enhance',
                    enhanceSource: null,
                    enhancementPath: true,
                    ladder: {
                        fromLevel: 7,
                        toLevel: 10,
                        fresh: false,
                        alreadyHeld: false,
                        fromEquipped: true,
                        isSelf: true,
                        baseCost: 0,
                    },
                })
            );
            expect(text).toContain('Enhanced, expected: +7 → +10 on the copy you wear = 90.0M.');
            expect(text).not.toContain('Cost basis');
        });

        test('a market buy names the purchase, the resale credit after tax and the total', () => {
            const text = detailText(
                rowWith(enhancement, 60_000_000, {
                    buys: [{ hrid: LEGS, name: 'Anchorbound Plate Legs', enhancementLevel: 10, price: 100_000_000 }],
                    credits: [{ hrid: LEGS, name: 'Anchorbound Plate Legs', enhancementLevel: 7, price: 40_000_000 }],
                    gross: 100_000_000,
                    credit: 40_000_000,
                    net: 60_000_000,
                    unpriced: [],
                    creditApplied: true,
                    source: 'market',
                })
            );
            expect(text).toContain(
                'Market: buy Anchorbound Plate Legs +10 for 100.0M, sell your +7 for 40.0M after tax = 60.0M.'
            );
            expect(text).not.toContain('Cost basis');
        });

        test('kept armor says it is kept rather than sold, once', () => {
            const text = detailText(
                rowWith({ type: 'cross_slot', currentHrid: LEGS }, 100_000_000, {
                    buys: [{ hrid: LEGS, name: 'Anchorbound Plate Legs', enhancementLevel: 10, price: 100_000_000 }],
                    credits: [],
                    gross: 100_000_000,
                    credit: 0,
                    net: 100_000_000,
                    unpriced: [],
                    source: 'market',
                    kept: [{ hrid: LEGS, name: 'Rough Legs', enhancementLevel: 3, price: 5_000_000, priced: true }],
                    keptValue: 5_000_000,
                })
            );
            expect(text).toContain('Market: buy Anchorbound Plate Legs +10 for 100.0M.');
            expect(text).toContain('Keeps Rough Legs +3 (5.0M resale not credited: the labyrinth needs every set).');
            expect(text.split('Rough Legs').length).toBe(2);
            expect(text).not.toContain('Total');
            const kept = [...container.querySelectorAll('[data-cost-explanation] div')].pop();
            expect(kept.getAttribute('title')).toContain('Keep gear the forced armor swaps replace');
        });

        test('an unpriced row says why it has no price', () => {
            const text = detailText(
                rowWith(enhancement, null, {
                    buys: [],
                    credits: [],
                    gross: null,
                    credit: 0,
                    net: null,
                    unpriced: ['Anchorbound Plate Legs'],
                    source: 'sim',
                    enhancementPath: true,
                })
            );
            expect(text).toContain('No price for Anchorbound Plate Legs');
            expect(text).toContain('Cost shows as');
        });

        test('the explanation sits right under the Exact line, before the per-fight rows', () => {
            ui._renderAllFightsResults(
                rowWith(enhancement, 90_000_000, {
                    buys: [],
                    credits: [],
                    gross: 90_000_000,
                    credit: 0,
                    net: 90_000_000,
                    unpriced: [],
                    source: 'enhance',
                    enhancementPath: true,
                }),
                container
            );
            const html = container.querySelector('[data-allfights-detail="0"]').innerHTML;
            const exact = html.indexOf('data-exact-figures');
            const explanation = html.indexOf('data-cost-explanation');
            const fight = html.indexOf('Monster');
            expect(exact).toBeGreaterThan(-1);
            expect(explanation).toBeGreaterThan(exact);
            if (fight > -1) expect(explanation).toBeLessThan(fight);
        });

        test('a held spare buys nothing and prints no zero-priced line', () => {
            const text = detailText(
                rowWith(enhancement, 0, {
                    buys: [{ hrid: LEGS, name: 'Anchorbound Plate Legs', enhancementLevel: 10, price: 0 }],
                    credits: [],
                    gross: 0,
                    credit: 0,
                    net: 0,
                    unpriced: [],
                    source: 'enhance',
                    ladder: { fromLevel: 10, toLevel: 10, alreadyHeld: true, fresh: false },
                })
            );
            expect(text).toContain('You already hold a +10 spare that meets +10: nothing to buy.');
            expect(text).not.toMatch(/— 0|Buy /);
        });

        test('a mirror row says it builds, never buys, and folds the resale into one line', () => {
            const text = detailText(
                rowWith({ ...enhancement, upgradeLevel: 12 }, 10_369_584_310, {
                    buys: [
                        { hrid: LEGS, name: 'Grandmaster Magic Charm', enhancementLevel: 12, price: 15_089_584_310 },
                    ],
                    credits: [
                        { hrid: LEGS, name: 'Grandmaster Magic Charm', enhancementLevel: 10, price: 4_720_000_000 },
                    ],
                    gross: 15_089_584_310,
                    credit: 4_720_000_000,
                    net: 10_369_584_310,
                    unpriced: [],
                    source: 'mirror',
                    enhanceSource: { label: 'Manual', detail: 'manual params' },
                    ladder: {
                        fromLevel: 10,
                        toLevel: 12,
                        fresh: false,
                        alreadyHeld: false,
                        mirror: { mirrorPrice: 612_500_000, mirrorCount: 2 },
                    },
                })
            );
            expect(text).toContain(
                "Mirror build, estimate: +11 and +10 copies + 2 Philosopher's Mirrors (612.5M each) = 15.1B"
            );
            expect(text).toContain('less 4.7B for your +10 sold = 10.4B');
            expect(text).toContain('Manual enhance rates.');
            expect(text).not.toMatch(/Buy |Total/);
        });

        test('a swap that buys nothing says so', () => {
            const text = detailText(
                rowWith(
                    { type: 'equipment', noPurchase: true, checkedSwap: true, pricingNote: 'You own this.' },
                    0,
                    null
                )
            );
            expect(text).toContain('Buys nothing');
            expect(text).toContain('You own this.');
        });

        test('a breakdown that lands on a different figure than the Cost cell is not shown', () => {
            const text = detailText(
                rowWith(enhancement, 5_000_000, {
                    buys: [],
                    credits: [],
                    gross: 9_000_000,
                    credit: 0,
                    net: 9_000_000,
                    unpriced: [],
                    source: 'sim',
                    enhancementPath: true,
                })
            );
            expect(text).toContain('Exact: Cost 5,000,000 coins');
            expect(text).not.toContain('Cost basis');
            expect(text).not.toContain('9,000,000');
        });

        test('a shrine row, which carries no breakdown, keeps its detail as it was', () => {
            const text = detailText(rowWith({ type: 'guild_shrine' }, 1_000_000, null, { partialCost: true }));
            expect(text).toContain('Exact: Cost 1,000,000 coins');
            expect(text).not.toMatch(/Cost basis|Buys nothing|No cost breakdown/);
        });

        test('a token row has no coin explanation', () => {
            const data = analysis();
            data.results = [
                {
                    ...data.results[0],
                    candidate: { type: 'labyrinth_buff', description: 'Token' },
                    costType: 'token',
                    cost: null,
                    tokenCost: 100,
                    attemptsSavedPerHundredTokens: 1,
                },
            ];
            ui._renderAllFightsResults(data, container);
            const detail = container.querySelector('[data-allfights-token-detail="0"]');
            expect(detail.textContent).not.toContain('Cost basis');
            expect(detail.textContent).not.toContain('Buys nothing');
        });
    });
});

describe('the budget plan when nothing is picked', () => {
    const fight = (i, winRate) => ({
        monsterHrid: `/monsters/m${i}`,
        monsterName: `Monster ${i}`,
        loadoutName: 'Loadout',
        roomLevel: 100,
        winRate,
        winRateDelta: winRate - 0.5,
        applied: true,
        trials: 1000,
    });
    const baseline = { fights: [fight(0, 0.5), fight(1, 0.5)], runClearChance: 0.25, expectedAttempts: 4 };
    const result = (description, over = {}) => ({
        candidate: { type: 'cross_slot', slot: '/equipment_types/two_hand', description },
        costType: 'gold',
        cost: 900_000_000,
        fights: [fight(0, 0.8), fight(1, 0.8)],
        appliedFights: 2,
        expectedAttempts: 2.5,
        attemptsDelta: -1.5,
        attemptsDeltaNoise: 0.1,
        significant: true,
        ...over,
    });
    const text = (results) => {
        ui._allFightsBudget = 500_000_000;
        const host = document.createElement('div');
        host.innerHTML = ui._renderBudgetPlan(results, baseline);
        ui._allFightsBudget = 0;
        return host.textContent;
    };

    beforeEach(() => {
        ui.buildPanel();
    });

    afterEach(() => {
        ui.destroy();
    });

    test('an upgrade skipped for being over budget says the cheapest costs more', () => {
        expect(text([result('Pricey Bow')])).toContain('the cheapest measured upgrade costs more');
    });

    test('an upgrade skipped as noise does not claim it costs more', () => {
        const out = text([result('Noisy Bow', { cost: 1_000, significant: false })]);
        expect(out).not.toContain('costs more');
        expect(out).toContain('nothing listed fits the budget and improves the metric');
    });

    test('a pick priced on part of its bill says the total leaves the guild tokens out', () => {
        const out = text([
            result('Force Shrine Lv3 → Lv4', {
                cost: 3_000,
                costDetail: { partialCost: 'guild tokens not priced', buys: [], credits: [], net: 3_000 },
            }),
        ]);
        expect(out).toContain('+ guild tokens not priced');
    });

    test.each([
        [false, true],
        [true, false],
    ])('Iron Cow Mode %s: the plan offers the marketplace %s', (ironCow, offered) => {
        game.ironCow = ironCow;
        const bought = { itemHrid: '/items/bow', enhancementLevel: 7, quantity: 1 };
        vi.spyOn(combatSimUI, 'upgradeRowPurchase').mockReturnValueOnce(bought);
        ui._allFightsBudget = 500_000_000;
        const host = document.createElement('div');
        const pick = result('Bow', {
            cost: 3_000,
            candidate: { type: 'tier', slot: '/equipment_types/two_hand', upgradeHrid: '/items/bow', upgradeLevel: 7 },
        });
        host.innerHTML = ui._renderBudgetPlan([pick], baseline);
        ui._allFightsBudget = 0;
        game.ironCow = false;
        expect(Boolean(host.querySelector('#mwi-labsim-budget-market'))).toBe(offered);
    });

    test('a fully priced plan does not', () => {
        expect(text([result('Plain Bow', { cost: 3_000 })])).not.toContain('guild tokens not priced');
    });

    test('an empty list gets the plain line', () => {
        const out = text([]);
        expect(out).toContain('Nothing in the list fits');
        expect(out).not.toContain('costs more');
    });
});

describe('the cost breakdown', () => {
    test('labels shared route comparisons without replacing the existing cost breakdown', () => {
        const setting = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'upgradeAdvisor_compareRoutes' ? true : fallback));
        const html = ui._renderCostBreakdown({
            buys: [],
            credits: [],
            gross: 180,
            net: 180,
            sharedRoute: {
                applied: false,
                route: 'craft',
                real: 170,
                cash: 100,
                reason: 'The craft is not known to be startable.',
            },
        });
        expect(html).toContain("Advisor's own quote (Craft 170 not used)");
        const unsupported = ui._renderCostBreakdown({
            buys: [],
            credits: [],
            sharedRoute: { applied: false, reason: '<img src=x>' },
        });
        expect(unsupported).toContain('&lt;img');
        expect(unsupported).not.toContain('<img');
        const compact = ui._renderAllFightsCostExplanation({
            cost: 10,
            candidate: {},
            costDetail: { net: 10, sharedRoute: { applied: false, reason: '<img src=x>' } },
        });
        expect(compact).toContain('&lt;img');
        expect(compact).not.toContain('<img');
        setting.mockRestore();
        expect(
            ui._renderCostBreakdown({
                buys: [],
                credits: [],
                sharedRoute: { applied: false, reason: 'No shared route is fully priced.' },
            })
        ).not.toContain("Advisor's own quote");
    });
    test('a sweep-priced buy names whose enhancing stats it ran on', () => {
        // Nothing is listed at that enhancement, so half the figure is a
        // simulated path — and the same path costs different money on different
        // benches. Same word the enhancement tooltip's chip uses.
        const html = ui._renderCostBreakdown({
            buys: [{ name: 'Fire Top', enhancementLevel: 7, price: 5_000_000 }],
            credits: [],
            gross: 5_000_000,
            net: 5_000_000,
            enhanceSource: { kind: 'pro', label: 'Pro', detail: 'Pro rates: enhancing 140' },
        });

        expect(html).toContain('Enhance rates: Pro');
        expect(html).toContain('Pro rates: enhancing 140');
    });

    test('a credit with no sale price says so rather than "0 back"', () => {
        const html = ui._renderCostBreakdown({
            buys: [{ name: 'Fire Top', enhancementLevel: 7, price: 5_000_000 }],
            credits: [{ name: 'Nature Top', enhancementLevel: 7, price: 0, noSalePrice: true }],
            gross: 5_000_000,
            net: 5_000_000,
        });
        expect(html).toContain('Sell Nature Top +7');
        expect(html).toContain('no sale price');
        expect(html).not.toContain('0 back');
    });

    test('a swap that keeps one piece and sells another lists the sale its Total takes off', () => {
        const html = ui._renderCostBreakdown({
            buys: [{ name: 'Fire Top', enhancementLevel: 7, price: 10_000_000 }],
            credits: [{ name: 'Nature Top', enhancementLevel: 5, price: 3_000_000 }],
            kept: [{ name: 'Water Top', enhancementLevel: 6, price: 2_000_000, priced: true }],
            keptValue: 2_000_000,
            gross: 10_000_000,
            net: 7_000_000,
        });
        expect(html).toContain('Keeping Water Top +6');
        expect(html).toContain('Sell Nature Top +5 — 3,000,000 back');
        expect(html).toContain('credit = 7,000,000');
    });

    test('a freed piece whose bid was cut to the cost says so', () => {
        const html = ui._renderCostBreakdown({
            buys: [],
            credits: [{ name: 'Mace', enhancementLevel: 3, price: 300_000_000 }],
            gross: 50_000_000,
            net: 0,
            freedCreditCapped: true,
            freedRawCredit: 300_000_000,
        });
        expect(html).toContain('Resale credit capped at what the upgrade costs');
        expect(html).toContain('300,000,000');
    });

    test('a priced credit still reads as money back', () => {
        const html = ui._renderCostBreakdown({
            buys: [{ name: 'Fire Top', enhancementLevel: 7, price: 5_000_000 }],
            credits: [{ name: 'Nature Top', enhancementLevel: 7, price: 1_920_000 }],
            gross: 5_000_000,
            net: 3_080_000,
        });
        expect(html).toContain('back');
        expect(html).not.toContain('no sale price');
    });

    test('a market-quoted buy says nothing about benches', () => {
        const html = ui._renderCostBreakdown({
            buys: [{ name: 'Fire Top', enhancementLevel: 0, price: 5_000_000 }],
            credits: [],
            gross: 5_000_000,
            net: 5_000_000,
            enhanceSource: null,
        });
        expect(html).not.toContain('Enhance rates');
    });
});

/**
 * The Skilling tab remembers which loadout to sim each skill with, per
 * character. It used to read that map once per page and write it back under
 * whoever was current at the moment of the write.
 */
describe('a Skill Loadouts row resolves its name among skilling loadouts only', () => {
    const SWORD = '/items/holy_sword';
    const AXE = '/items/holy_hatchet';
    const gameData = {
        itemDetailMap: {
            [SWORD]: { equipmentDetail: { type: '/equipment_types/main_hand' } },
            [AXE]: { equipmentDetail: { type: '/equipment_types/woodcutting_tool' } },
        },
    };
    let restore;

    beforeEach(() => {
        // A combat loadout first in the game's order, sharing its name with the Woodcutting one
        const snapshots = [
            {
                id: 1,
                name: 'Main',
                actionTypeHrid: '/action_types/combat',
                equipment: [{ itemLocationHrid: '/item_locations/main_hand', itemHrid: SWORD, enhancementLevel: 10 }],
            },
            {
                id: 2,
                name: 'Main',
                actionTypeHrid: '/action_types/woodcutting',
                equipment: [
                    { itemLocationHrid: '/item_locations/woodcutting_tool', itemHrid: AXE, enhancementLevel: 5 },
                ],
            },
        ];
        const store = bundledLoadoutSnapshotMock;
        const saved = { getAllSnapshots: store.getAllSnapshots, resolveEquipment: store.resolveEquipment };
        store.getAllSnapshots = () => snapshots;
        store.resolveEquipment = (snapshot) => snapshot.equipment;
        restore = () => Object.assign(store, saved);
        ui._skillLoadouts = { '/skills/woodcutting': 'Main' };
    });

    afterEach(() => {
        restore();
        ui._skillLoadouts = {};
    });

    test('the woodcutting room wears the woodcutting loadout, not the combat one of the same name', () => {
        const map = ui._buildSkillEquipmentMap(gameData);
        expect(map['/skills/woodcutting']).toEqual({
            '/equipment_types/woodcutting_tool': { hrid: AXE, enhancementLevel: 5 },
        });
    });

    test('a loadout takes its talismans over the slotted ones, belt of its own or not', async () => {
        const { default: dm } = await import('../../core/data-manager.js');
        const row = (id, slotIndex, grade) => ({
            id,
            slotIndex,
            modifiers: [{ hrid: '/talisman_modifiers/a', grade }],
        });
        const all = [row(1, 1, 2), row(2, 2, 3), row(3, 0, 5)];
        const saved = { owned: dm.getCharacterTalismans, slotted: dm.getSlottedTalismans };
        Object.assign(dm, { getCharacterTalismans: () => all, getSlottedTalismans: () => all.slice(0, 2) });
        const [, woodcutting] = bundledLoadoutSnapshotMock.getAllSnapshots();
        const grades = (map) => {
            woodcutting.talismanIdMap = map;
            const list = ui._buildSkillTalismanMap()['/skills/woodcutting'];
            return Object.fromEntries(list.map((t) => [t.slotIndex, t.modifiers[0].grade]));
        };
        expect(grades(undefined)).toEqual({ 1: 2, 2: 3 });
        expect(grades({ 1: 3, 2: 0, 3: 0 })).toEqual({ 1: 5, 2: 3 });
        expect(grades({ 1: 0, 2: 0, 3: 0 })).toEqual({});
        Object.assign(dm, { getCharacterTalismans: saved.owned, getSlottedTalismans: saved.slotted });
    });

    test('a slot the loadout leaves empty keeps the worn item, but no other skill tool', () => {
        const neck = { hrid: '/items/necklace_of_speed', enhancementLevel: 2 };
        const map = ui._buildSkillEquipmentMap(gameData, {
            '/equipment_types/neck': neck,
            '/equipment_types/milking_tool': { hrid: '/items/brush', enhancementLevel: 0 },
        });
        expect(map['/skills/woodcutting']).toEqual({
            '/equipment_types/woodcutting_tool': { hrid: AXE, enhancementLevel: 5 },
            '/equipment_types/neck': neck,
        });
    });

    test('a belt saved under its old hrid stays in the kit under the new one, so its talismans still count', () => {
        const [, woodcutting] = bundledLoadoutSnapshotMock.getAllSnapshots();
        woodcutting.equipment.push({
            itemLocationHrid: '/item_locations/belt',
            itemHrid: '/items/large_talisman_belt',
            enhancementLevel: 3,
        });
        const renamed = {
            itemDetailMap: {
                ...gameData.itemDetailMap,
                '/items/orions_belt': { equipmentDetail: { type: '/equipment_types/belt' } },
            },
        };
        expect(ui._buildSkillEquipmentMap(renamed)['/skills/woodcutting']).toEqual({
            '/equipment_types/woodcutting_tool': { hrid: AXE, enhancementLevel: 5 },
            '/equipment_types/belt': { hrid: '/items/orions_belt', enhancementLevel: 3 },
        });
    });
});

describe('the Skilling tab’s per-character loadout assignments', () => {
    beforeEach(() => {
        game.loadoutNames = { l1: 'Main WC', l2: 'Alt WC' };
        game.characterId = 'me';
        storage.values = {
            labSimSkillingLoadouts_me: { '/skills/woodcutting': 'Main WC' },
            labSimSkillingLoadouts_alt: { '/skills/woodcutting': 'Alt WC' },
        };
        storage.written = {};
        ui.buildPanel();
    });

    afterEach(() => {
        game.characterId = 'me';
        game.loadoutNames = {};
        storage.values = {};
        ui._skillLoadouts = {};
        ui._skillLoadoutsKey = null;
        ui.destroy();
    });

    test('a render after a switch offers the arriving character’s assignments', async () => {
        await ui._renderSkillLoadoutTable();
        expect(ui._skillLoadouts['/skills/woodcutting']).toBe('Main WC');

        game.characterId = 'alt';
        await ui._renderSkillLoadoutTable();

        expect(ui._skillLoadouts['/skills/woodcutting']).toBe('Alt WC');
    });

    test('an unset skill takes the store’s default-first pick, not the first loadout filed for it', async () => {
        // 'Main WC' is listed first (and is not the default); the game's pick is the default 'Alt WC'.
        // A skill the store picks nothing for (no default, no All Skills default) stays on Current Gear.
        storage.values = {};
        game.skillPick = { '/action_types/woodcutting': 'Alt WC', '/action_types/foraging': 'Everything' };
        try {
            await ui._renderSkillLoadoutTable();
            expect(ui._skillLoadouts['/skills/woodcutting']).toBe('Alt WC');
            expect(ui._skillLoadouts['/skills/foraging']).toBe('Everything');
            expect(ui._skillLoadouts['/skills/milking']).toBeUndefined();
        } finally {
            game.skillPick = {};
        }
    });

    test('a loadout whose name holds a quote is offered, and saved, under its whole name', async () => {
        game.loadoutNames = { l1: 'Main WC', l3: 'The "Good" Axe' };
        await ui._renderSkillLoadoutTable();
        const select = ui.panel.querySelector('[data-skill-loadout="/skills/woodcutting"]');
        expect([...select.options].map((o) => o.value)).toContain('The "Good" Axe');

        select.value = 'The "Good" Axe';
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        await vi.waitFor(() => expect(storage.written.labSimSkillingLoadouts_me).toBeDefined());
        expect(storage.written.labSimSkillingLoadouts_me['/skills/woodcutting']).toBe('The "Good" Axe');
    });

    test('a change made from a table left on screen across a switch is written back to its own character', async () => {
        await ui._renderSkillLoadoutTable();
        // The panel is sitting on the Skilling tab; nothing re-renders it, so
        // the rows on screen are still the departing character's
        game.characterId = 'alt';
        const select = ui.panel.querySelector('[data-skill-loadout="/skills/woodcutting"]');
        select.value = 'Alt WC';
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        await vi.waitFor(() => expect(storage.written.labSimSkillingLoadouts_me).toBeDefined());

        expect(storage.written.labSimSkillingLoadouts_alt).toBeUndefined();
        expect(storage.written.labSimSkillingLoadouts_me['/skills/woodcutting']).toBe('Alt WC');
    });

    test('a pull of the map replaces what the table holds and redraws it', async () => {
        await ui._renderSkillLoadoutTable();
        storage.values.labSimSkillingLoadouts_me = { '/skills/woodcutting': 'Alt WC' };

        await ui._adoptPulledSkillLoadouts({ settings: ['labSimSkillingLoadouts_me'] });

        expect(ui._skillLoadouts['/skills/woodcutting']).toBe('Alt WC');
        const select = ui.panel.querySelector('[data-skill-loadout="/skills/woodcutting"]');
        expect(select.querySelector('option[selected]').value).toBe('Alt WC');
    });

    test('a pull of someone else’s key leaves the table alone', async () => {
        await ui._renderSkillLoadoutTable();
        storage.values.labSimSkillingLoadouts_me = { '/skills/woodcutting': 'Alt WC' };

        await ui._adoptPulledSkillLoadouts({ settings: ['labSimSkillingLoadouts_alt'] });

        expect(ui._skillLoadouts['/skills/woodcutting']).toBe('Main WC');
    });

    test('a change after a pull keeps the pulled assignments instead of writing the stale map over them', async () => {
        await ui._renderSkillLoadoutTable();
        // A pull landed in storage and the hook has not run yet
        storage.values.labSimSkillingLoadouts_me = {
            '/skills/woodcutting': 'Main WC',
            '/skills/foraging': 'Alt WC',
        };
        const select = ui.panel.querySelector('[data-skill-loadout="/skills/woodcutting"]');
        select.value = 'Alt WC';
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        await vi.waitFor(() => expect(storage.written.labSimSkillingLoadouts_me).toBeDefined());

        expect(storage.written.labSimSkillingLoadouts_me['/skills/foraging']).toBe('Alt WC');
        expect(storage.written.labSimSkillingLoadouts_me['/skills/woodcutting']).toBe('Alt WC');
    });

    test('two quick edits both survive: each save folds into the newest value, not a stale read', async () => {
        await ui._renderSkillLoadoutTable();
        storage.values.labSimSkillingLoadouts_me = { '/skills/woodcutting': 'Main WC', '/skills/foraging': 'Main WC' };

        await Promise.all([
            ui._saveSkillLoadout('/skills/woodcutting', 'Alt WC'),
            ui._saveSkillLoadout('/skills/foraging', 'Alt WC'),
        ]);

        expect(storage.written.labSimSkillingLoadouts_me['/skills/woodcutting']).toBe('Alt WC');
        expect(storage.written.labSimSkillingLoadouts_me['/skills/foraging']).toBe('Alt WC');
    });
});

/**
 * The Upgrade tab's room-level ranking: the checkbox that turns the second,
 * dearer pass on, the target floor it aims at, and the two columns it adds.
 *
 * Off by default, so an unchanged tab is exactly today's tab.
 */
describe('ranking upgrades by room levels', () => {
    const box = () => ui.panel.querySelector('#mwi-labsim-upgrade-room-levels');
    const floorInput = () => ui.panel.querySelector('#mwi-labsim-upgrade-target-floor');

    let singleSpy;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = { '/monsters/mimic': 130 };
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], guildShrineLevels: {} }];

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        await ui._restoreUpgradeSelection();
        ui.panel.querySelector('#mwi-labsim-level-source').value = 'configure';

        singleSpy = vi
            .spyOn(upgradeAdvisor, 'runLabyrinthUpgradeAnalysis')
            .mockResolvedValue({ baseline: null, results: [] });
    });

    afterEach(() => {
        singleSpy.mockRestore();
        game.players = [];
        ui.destroy();
    });

    test('is off until it is asked for, and hides the floor box with it', () => {
        expect(box().checked).toBe(false);
        expect(ui.panel.querySelector('#mwi-labsim-target-floor-label').style.display).toBe('none');
    });

    test('reaches the single-fight analysis with the window and the fight cap', async () => {
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[0][0].rankByRoomLevels).toBe(false);

        box().checked = true;
        box().dispatchEvent(new window.Event('change', { bubbles: true }));
        expect(ui.panel.querySelector('#mwi-labsim-target-floor-label').style.display).toBe('flex');

        await ui._onUpgradeAnalyze();
        const params = singleSpy.mock.calls[1][0];
        expect(params.rankByRoomLevels).toBe(true);
        // The search window comes from the character, and a probe is bounded by
        // the same Max fights every other sim on this tab is
        expect(params.referenceLevel).toBeGreaterThan(0);
        // The standard fight budget every capped labyrinth sim stops at — it
        // was a per-tab setting whose default was this same number
        expect(params.maxTrials).toBe(20000);
    });

    test('the choice and the target floor are remembered like their neighbours', async () => {
        box().checked = true;
        box().dispatchEvent(new window.Event('change', { bubbles: true }));
        floorInput().value = '7';
        floorInput().dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();

        expect(storage.written.labSimUpgradeRoomLevels_me).toBe(true);
        expect(storage.written.labSimUpgradeTargetFloor_me).toBe(7);
    });

    test('the table gains a Levels and a Floor column, and +0 is legible', () => {
        const container = ui.panel.querySelector('#mwi-labsim-upgrade-results');
        ui._renderUpgradeResults(
            {
                baseline: { winRate: 0.5, encounters: 50, attempts: 100 },
                roomLevels: {
                    baselineLevel: 120,
                    baselineFloor: 5,
                    baselineCleared: true,
                    measured: 2,
                    aborted: false,
                    shortlistSize: 6,
                    threshold: 0.7,
                    targetFloor: 6,
                },
                results: [
                    {
                        candidate: { description: 'Deep Upgrade' },
                        costType: 'gold',
                        cost: 1e6,
                        winRate: 0.6,
                        winRateDelta: 0.1,
                        metricType: 'winRate',
                        roomLevelDelta: 20,
                        maxRoomLevel: 140,
                        floorReached: 6,
                        roomLevelMeasured: true,
                    },
                    {
                        candidate: { description: 'Flat Upgrade' },
                        costType: 'gold',
                        cost: 5e5,
                        winRate: 0.51,
                        winRateDelta: 0.01,
                        metricType: 'winRate',
                        roomLevelDelta: 0,
                        maxRoomLevel: 120,
                        floorReached: 5,
                        roomLevelMeasured: true,
                    },
                ],
            },
            container
        );

        const html = container.innerHTML;
        expect(html).toContain('Levels');
        expect(html).toContain('Floor');
        expect(html).toContain('+20');
        // The upgrade that changes nothing says so, rather than going blank
        expect(html).toContain('+0');
        // Floor 6's requirement is the top of its band, not its average room
        expect(html).toContain('room level <b>140</b>');
        // Ranked in levels, so the biggest gain is the first row
        expect(html.indexOf('Deep Upgrade')).toBeLessThan(html.indexOf('Flat Upgrade'));
    });

    test('a row nobody searched does not read as a measured zero', () => {
        const container = ui.panel.querySelector('#mwi-labsim-upgrade-results');
        ui._renderUpgradeResults(
            {
                baseline: { winRate: 0.5, encounters: 50, attempts: 100 },
                roomLevels: {
                    baselineLevel: 120,
                    baselineFloor: 5,
                    baselineCleared: true,
                    measured: 1,
                    aborted: false,
                    shortlistSize: 6,
                    threshold: 0.7,
                    targetFloor: 6,
                },
                results: [
                    {
                        candidate: { description: 'Measured Zero' },
                        costType: 'gold',
                        cost: 5e5,
                        winRate: 0.51,
                        winRateDelta: 0.01,
                        metricType: 'winRate',
                        roomLevelDelta: 0,
                        maxRoomLevel: 120,
                        floorReached: 5,
                        roomLevelMeasured: true,
                    },
                    {
                        candidate: { description: 'Never Searched' },
                        costType: 'gold',
                        cost: 4e5,
                        winRate: 0.505,
                        winRateDelta: 0.005,
                        metricType: 'winRate',
                        roomLevelDelta: 0,
                        maxRoomLevel: null,
                        floorReached: null,
                        roomLevelMeasured: false,
                    },
                ],
            },
            container
        );

        /**
         * The Levels cell of the row a description names.
         * @param {string} description - The candidate's description
         * @returns {Element} The cell
         */
        const levelsCell = (description) => {
            const row = [...container.querySelectorAll('tr')].find((tr) => tr.textContent.includes(description));
            expect(row).toBeTruthy();
            // By header rather than by a hard-coded index, so a column added to
            // the table does not silently move this assertion onto another cell
            const headers = [...row.closest('table').querySelectorAll('th')].map((th) => th.textContent);
            const column = headers.findIndex((text) => text.startsWith('Levels'));
            expect(column).toBeGreaterThan(-1);
            return row.querySelectorAll('td')[column];
        };

        const measured = levelsCell('Measured Zero');
        const unmeasured = levelsCell('Never Searched');

        // A measured zero stays a confident, real zero
        expect(measured.textContent.trim()).toBe('+0');
        // "we looked and it does nothing" and "we did not look" are different
        // answers, and the cell itself has to say which
        expect(unmeasured.textContent.trim()).not.toBe('+0');
        expect(unmeasured.textContent.trim()).not.toBe('');

        // Both keep their hover text, and it still says which is which
        expect(measured.getAttribute('title')).toContain('Clears room level 120');
        expect(unmeasured.getAttribute('title')).toContain('Not searched');
    });

    test('the table is untouched when the pass was not run', () => {
        const container = ui.panel.querySelector('#mwi-labsim-upgrade-results');
        ui._renderUpgradeResults(
            {
                baseline: { winRate: 0.5, encounters: 50, attempts: 100 },
                roomLevels: null,
                results: [
                    {
                        candidate: { description: 'Some Upgrade' },
                        costType: 'gold',
                        cost: 1e6,
                        winRate: 0.6,
                        winRateDelta: 0.1,
                        metricType: 'winRate',
                    },
                ],
            },
            container
        );

        expect(container.innerHTML).not.toContain('Levels');
    });
});

/**
 * The Skilling tab's upgrade analysis is the one run behind this panel that is
 * not a worker sim: it is main-thread arithmetic that yields between candidates
 * and stops only when `_skillingAborted` is set. The feature's `disable()`
 * cancels every worker run on a character switch and never reached this one.
 */
describe('a skilling analysis left running by a character switch', () => {
    beforeEach(() => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.characterId = 'me';
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], guildShrineLevels: {} }];
        game.editedDTOs = {
            p1: { hrid: 'p1', equipment: {}, abilities: [], communityBuffLevels: {}, tokenUpgrades: {} },
        };
    });

    afterEach(() => {
        game.characterId = 'me';
        game.editedDTOs = null;
        ui._skillingSortHandler = null;
        ui.destroy();
    });

    test('a queued second click does not start a concurrent skilling analysis', async () => {
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');

        let finish;
        const spy = vi.spyOn(upgradeAdvisor, 'runSkillingUpgradeAnalysis').mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve({ baseline: { clearRate: 0.5, xpPerRoom: 10 }, results: [] });
                })
        );

        const first = ui._onSkillingUpgradeAnalyze();
        const second = ui._onSkillingUpgradeAnalyze();
        await settle();

        expect(spy).toHaveBeenCalledTimes(1);
        expect(ui._skillingRunning).toBe(true);

        finish();
        await Promise.all([first, second]);
        expect(ui._skillingRunning).toBe(false);

        spy.mockRestore();
    });

    test('runs on a copy of the build, so a level-up the editor follows mid-run does not reach it', async () => {
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');
        ui._skillingSortHandler = null;

        let received;
        let finish;
        const spy = vi.spyOn(upgradeAdvisor, 'runSkillingUpgradeAnalysis').mockImplementation((params) => {
            received = params.editorDTO;
            return new Promise((resolve) => {
                finish = () => resolve({ baseline: { clearRate: 0.5, xpPerRoom: 10 }, results: [] });
            });
        });

        const run = ui._onSkillingUpgradeAnalyze();
        await settle();
        expect(spy).toHaveBeenCalledTimes(1);

        const editorDTOs = ui._skillingEditor.getEditedDTOs();
        const live = editorDTOs[ui._skillingEditor.getSelfHrid()] || Object.values(editorDTOs)[0];
        expect(received).not.toBe(live);
        expect(received).toEqual(live);

        finish();
        await run;
        spy.mockRestore();
    });

    test('is stopped by the teardown, and does not draw into the arriving character’s panel', async () => {
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');
        ui._skillingSortHandler = null;

        let onProgress;
        let abortSignal;
        let finish;
        const spy = vi
            .spyOn(upgradeAdvisor, 'runSkillingUpgradeAnalysis')
            .mockImplementation((_params, progress, options) => {
                onProgress = progress;
                abortSignal = options.abortSignal;
                return new Promise((resolve) => {
                    finish = () =>
                        resolve({
                            baseline: { clearRate: 0.5, xpPerRoom: 10 },
                            results: [
                                {
                                    candidate: { description: 'Cheese Hat +5' },
                                    costType: 'gold',
                                    cost: 1e6,
                                    clearRate: 0.6,
                                    clearRateDelta: 0.1,
                                    xpPerRoom: 11,
                                    xpPerRoomDelta: 1,
                                    metricType: 'clearRate',
                                },
                            ],
                        });
                });
            });

        const run = ui._onSkillingUpgradeAnalyze();
        await settle();
        expect(spy).toHaveBeenCalledTimes(1);

        // The switch: the feature is disabled and re-initialised around it
        ui.destroy();
        game.characterId = 'alt';
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');

        // Nothing in the worker-cancel path reaches this loop; only the flag does
        expect(abortSignal()).toBe(true);

        // A progress tick re-reads `this.panel`, which is now the arriving
        // character's
        const fill = ui.panel.querySelector('#mwi-labsim-skilling-progress-fill');
        fill.style.width = '';
        onProgress({ current: 3, total: 10, description: 'Cheese Hat +5' });
        expect(fill.style.width).toBe('');

        finish();
        await run;

        // Nothing drawn into the arriving character's table, and — the
        // accumulating half — their own sort handler not replaced by one bound
        // to the container that went away with the previous panel
        expect(ui.panel.querySelector('#mwi-labsim-skilling-results').innerHTML).toBe('');
        expect(ui._skillingSortHandler).toBeNull();

        spy.mockRestore();
    });
});

describe('the Skilling tab’s room levels, goal planner and Sim together', () => {
    const roomLevelsBox = () => ui.panel.querySelector('#mwi-labsim-skilling-room-levels');
    const clearInput = () => ui.panel.querySelector('#mwi-labsim-skilling-target-clear');
    const floorInput = () => ui.panel.querySelector('#mwi-labsim-skilling-target-floor');
    const goalResults = () => ui.panel.querySelector('#mwi-labsim-skilling-goal-results');
    const change = (el) => el.dispatchEvent(new window.Event('change', { bubbles: true }));

    const tableRow = (over = {}) => ({
        costType: 'gold',
        cost: 1000,
        clearRate: 0.6,
        clearRateDelta: 0.1,
        metricType: 'clearRate',
        ...over,
        candidate: { type: 'enhancement', slot: '/equipment_types/body', description: 'Plain', ...over.candidate },
    });

    beforeEach(async () => {
        storage.written = {};
        storage.values = {};
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');
        await settle();
    });

    afterEach(() => {
        game.levelPenalty = 0;
        game.editedDTOs = null;
        game.players = [];
        ui.destroy();
    });

    test('the room-level options start off, and the Target clear box starts at the shared setting', () => {
        expect(roomLevelsBox().checked).toBe(false);
        expect(clearInput().value).toBe('70');
        expect(floorInput().value).toBe('');
    });

    test('they are remembered per character like the tab’s other inputs', async () => {
        roomLevelsBox().checked = true;
        change(roomLevelsBox());
        clearInput().value = '55';
        change(clearInput());
        floorInput().value = '4';
        change(floorInput());
        await settle();

        expect(storage.written.labSimSkillingRoomLevels_me).toBe(true);
        expect(storage.written.labSimSkillingTargetClear_me).toBe(55);
        expect(storage.written.labSimSkillingTargetFloor_me).toBe(4);
    });

    test('and put back when the tab opens', async () => {
        storage.values = {
            labSimSkillingRoomLevels_me: true,
            labSimSkillingTargetClear_me: 80,
            labSimSkillingTargetFloor_me: 3,
        };
        ui.destroy();
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');
        await settle();

        expect(roomLevelsBox().checked).toBe(true);
        expect(clearInput().value).toBe('80');
        expect(floorInput().value).toBe('3');
    });

    test('with the options off the tables keep their columns and gain only the pick boxes', () => {
        const container = document.createElement('div');
        ui._renderSkillingUpgradeResults(
            { baseline: { clearRate: 0.5 }, results: [tableRow({ candidate: { description: 'Hat' } })] },
            container
        );

        expect(container.querySelectorAll('th').length).toBe(9);
        expect(container.textContent).not.toContain('Levels');
        expect(container.querySelector('[data-skilling-room-level-summary]')).toBeNull();
        expect(container.querySelectorAll('input[data-skilling-pick]').length).toBe(1);
    });

    test('changing the Floor re-marks the table on screen; changing Target clear flags the levels stale', () => {
        const row = tableRow({
            candidate: { description: 'Deep' },
            roomLevelMeasured: true,
            roomLevelDelta: 20,
            maxRoomLevel: 60,
            floorReached: 2,
        });
        const analysisResult = {
            baseline: { clearRate: 0.5 },
            roomLevels: {
                baselineLevel: 40,
                baselineFloor: 1,
                baselineCleared: true,
                shortlistSize: 6,
                threshold: 0.7,
                targetFloor: 3,
            },
            results: [row],
        };
        const container = ui.panel.querySelector('#mwi-labsim-skilling-results');
        ui._renderSkillingUpgradeResults(analysisResult, container);
        ui._skillingAnalysis = { analysisResult };
        expect(container.querySelector('[data-reaches-target]').dataset.reachesTarget).toBe('0');

        clearInput().value = '70';
        floorInput().value = '2';
        change(floorInput());

        expect(container.querySelector('[data-reaches-target]').dataset.reachesTarget).toBe('1');
        expect(container.textContent).toContain('Floor 2 needs room level 60');
        expect(container.textContent).not.toContain('re-measure');

        clearInput().value = '55';
        change(clearInput());
        expect(container.textContent).toContain('re-run Analyze Upgrades to re-measure');

        clearInput().value = '70';
        change(clearInput());
        expect(container.textContent).not.toContain('re-measure');
    });

    test('measured rows show levels and floor, target-reaching rows are marked, unmeasured read a dash', () => {
        const container = document.createElement('div');
        const results = [
            tableRow({
                candidate: { description: 'Deep' },
                roomLevelMeasured: true,
                roomLevelDelta: 20,
                maxRoomLevel: 60,
                floorReached: 2,
            }),
            tableRow({
                candidate: { description: 'Shallow', slot: '/equipment_types/legs' },
                roomLevelMeasured: true,
                roomLevelDelta: 2,
                maxRoomLevel: 42,
                floorReached: 1,
            }),
            tableRow({ candidate: { description: 'Unsearched', slot: '/equipment_types/head' } }),
        ];
        ui._renderSkillingUpgradeResults(
            {
                baseline: { clearRate: 0.5 },
                roomLevels: {
                    baselineLevel: 40,
                    baselineFloor: 1,
                    baselineCleared: true,
                    shortlistSize: 6,
                    threshold: 0.7,
                    targetFloor: 2,
                },
                results,
            },
            container
        );

        const rows = [...container.querySelectorAll('tbody tr')];
        const byName = (name) => rows.find((tr) => tr.textContent.includes(name));
        expect(byName('Deep').textContent).toContain('+20');
        expect(byName('Deep').querySelector('[data-reaches-target]').dataset.reachesTarget).toBe('1');
        expect(byName('Shallow').querySelector('[data-reaches-target]').dataset.reachesTarget).toBe('0');
        expect(byName('Unsearched').textContent).toContain('—');
        expect(byName('Unsearched').textContent).not.toContain('+0');
        expect(container.textContent).toContain('Floor 2 needs room level 60');
    });

    describe('against the skilling model', () => {
        const dto = () => ({
            cookingLevel: 100,
            foragingLevel: 100,
            equipment: {},
            houseRooms: {},
            tokenUpgrades: {},
            communityBuffLevels: { productionEfficiency: 5, experience: 4 },
        });

        /** Run Analyze Upgrades for Cooking with the shared advisor stubbed out. */
        const analyze = async (dtoExtra = {}) => {
            game.players = [{ hrid: 'p1' }];
            game.editedDTOs = { p1: { ...dto(), ...dtoExtra } };
            const filter = ui.panel.querySelector('#mwi-labsim-skilling-filter');
            filter.value = '/skills/cooking';
            ui.panel.querySelector('#mwi-labsim-skilling-useskip').checked = false;
            ui.panel.querySelector('#mwi-labsim-skilling-level').value = '10';
            // Several levels at once: a single one is worth less than a room level
            ui.panel.querySelector('#mwi-labsim-skilling-community-level').value = '10';
            const spy = vi
                .spyOn(upgradeAdvisor, 'runSkillingUpgradeAnalysis')
                .mockResolvedValue({ baseline: { clearRate: 0.4, xpPerRoom: 500 }, results: [] });
            await ui._onSkillingUpgradeAnalyze();
            spy.mockRestore();
        };

        beforeEach(() => {
            game.levelPenalty = 0.01;
        });

        test.each([
            ['the live character', { hrid: 'p1' }, '1.1K gold'],
            ['an imported profile', { hrid: 'p2' }, '700 gold'],
        ])('one held piece two rows read at two levels, for %s', async (_name, extra, shown) => {
            game.inventory = [{ itemHrid: '/items/x', enhancementLevel: 5, count: 1 }];
            try {
                await analyze(extra);
                const context = ui._skillingAnalysis;
                const row = (hrid, skillKey, enhancementLevel, price) =>
                    tableRow({
                        cost: 1000 - price,
                        costType: 'gold',
                        metricType: 'clearRate',
                        candidate: {
                            description: hrid,
                            type: 'skilling_gear',
                            skillKey,
                            slot: '/equipment_types/body',
                            upgradeHrid: hrid,
                            currentHrid: '/items/x',
                        },
                        costDetail: { credits: [{ hrid: '/items/x', enhancementLevel, price }], credit: price },
                    });
                context.analysisResult.results = [
                    row('/items/a', '/skills/milking', 0, 400),
                    row('/items/b', '/skills/cooking', 5, 900),
                ];
                ui._skillingChecked = [0, 1];
                await ui._onSkillingCombine();

                const cost = ui.panel.querySelector('[data-combo-cost]').textContent;
                expect(cost).toBe(shown);
            } finally {
                game.inventory = null;
            }
        });

        test('Analyze Upgrades measures the shortlist in room levels when asked', async () => {
            roomLevelsBox().checked = true;
            clearInput().value = '30';
            floorInput().value = '1';
            await analyze();

            const { analysisResult } = ui._skillingAnalysis;
            const summary = analysisResult.roomLevels;
            // The efficiency level already bought adds 0.15: 0.65 - 0.01 L >= 0.3 holds through level 35
            expect(summary.baselineLevel).toBe(35);
            expect(summary.baselineFloor).toBe(0);
            expect(summary.targetFloor).toBe(1);
            const efficiency = analysisResult.results.find((r) => r.candidate.buffKey === 'productionEfficiency');
            expect(efficiency.roomLevelMeasured).toBe(true);
            expect(efficiency.maxRoomLevel).toBeGreaterThan(35);
            // The Experience buff changes what a room pays, never whether it clears
            const xp = analysisResult.results.find((r) => r.candidate.buffKey === 'experience');
            expect(xp.roomLevelMeasured).toBe(false);
            expect(ui.panel.querySelector('#mwi-labsim-skilling-results').textContent).toContain('Levels');
        });

        test('with Room levels off nothing is searched and the table has no level columns', async () => {
            await analyze();

            expect(ui._skillingAnalysis.analysisResult.roomLevels).toBeUndefined();
            expect(ui.panel.querySelector('#mwi-labsim-skilling-results').textContent).not.toContain('Levels');
        });

        test('Plan to goal needs an analysis first', async () => {
            await ui._onSkillingPlan();

            expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toContain('Analyze Upgrades first');
        });

        test('Plan to goal buys toward the Target clear % and shows the step table', async () => {
            await analyze();
            clearInput().value = '56';
            floorInput().value = '';
            await ui._onSkillingPlan();

            expect(goalResults().querySelectorAll('[data-plan-step]').length).toBeGreaterThanOrEqual(1);
            expect(goalResults().querySelector('[data-plan-verdict]').textContent).toMatch(
                /Best plan found reaches the goal at total/
            );
            expect(goalResults().innerHTML).toContain('Step cost');
        });

        test('a goal no candidate can reach says so', async () => {
            await analyze();
            clearInput().value = '100';
            await ui._onSkillingPlan();

            expect(goalResults().querySelector('[data-plan-verdict]').textContent).toMatch(
                /Not reachable (even weighing all \d+ candidates?|with these candidates)/
            );
        });

        test('Sim together applies the ticked rows at once and reports the combined result', async () => {
            await analyze();
            const boxes = [...ui.panel.querySelectorAll('input[data-skilling-pick]')];
            expect(boxes.length).toBeGreaterThan(0);
            boxes[0].click();
            await ui._onSkillingCombine();

            expect(goalResults().textContent).toContain('Upgrades together');
            expect(goalResults().querySelector('[data-combo-clear]')).not.toBeNull();
            expect(ui.panel.querySelector('#mwi-labsim-skilling-checked-count').textContent).toBe('1 checked');
        });

        test('with nothing ticked it asks for a row rather than simming nothing', async () => {
            await analyze();
            await ui._onSkillingCombine();

            expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toContain('Tick at least one');
        });
    });

    test('ticking two rows for one slot says the later one was taken', async () => {
        const rows = [
            tableRow({ candidate: { description: 'Top A', upgradeHrid: '/items/a', currentHrid: '/items/x' } }),
            tableRow({ candidate: { description: 'Top B', upgradeHrid: '/items/b', currentHrid: '/items/x' } }),
        ];
        const analysisResult = { baseline: { clearRate: 0.5, xpPerRoom: 100 }, results: rows };
        const container = ui.panel.querySelector('#mwi-labsim-skilling-results');
        ui._renderSkillingUpgradeResults(analysisResult, container);
        ui._skillingAnalysis = {
            analysisResult,
            roomLevel: 10,
            targetSkill: null,
            baseSetup: {
                dto: { equipment: { '/equipment_types/body': { hrid: '/items/x', enhancementLevel: 0 } } },
                skillEquipmentMap: {},
            },
            evaluate: (setup) => ({
                clearRate: setup.dto.equipment['/equipment_types/body']?.hrid === '/items/b' ? 0.7 : 0.5,
                xpPerRoom: 100,
            }),
            skills: [],
        };

        for (const box of container.querySelectorAll('input[data-skilling-pick]')) box.click();
        await ui._onSkillingCombine();

        expect(goalResults().querySelector('[data-combo-conflict]').textContent).toContain('the later one was taken');
        expect(goalResults().querySelector('[data-combo-clear]').textContent).toBe('70.0%');
        expect(goalResults().textContent).toContain('Top B');
    });

    test('sorted by the change in tries, the upgrade that opens a room leads and unstated changes are last', () => {
        const container = document.createElement('div');
        const gear = (description, triesDelta) =>
            tableRow({ candidate: { description }, rooms: { affected: 1, total: 2 }, tries: 7, triesDelta });
        const results = [
            gear('Still stuck A', NaN),
            gear('Small help', -0.5),
            gear('Still stuck B', NaN),
            gear('Hurts', 0.3),
            gear('Opens the room', -Infinity),
            gear('Big help', -2),
        ];
        ui._renderSkillingUpgradeResults({ baseline: { clearRate: 0.5 }, results }, container);
        const header = () =>
            [...container.querySelectorAll('th')].find((cell) => cell.textContent.startsWith('\u0394Tries'));
        header().click();
        header().click();
        const rows = [...container.querySelectorAll('tr[data-skilling-gold-row]')].map((tr) => tr.textContent);
        const order = ['Opens the room', 'Big help', 'Small help', 'Hurts', 'Still stuck A', 'Still stuck B'];
        expect(rows).toHaveLength(6);
        order.forEach((name, index) => expect(rows[index]).toContain(name));
        expect(rows[0]).toContain('-\u221e');
    });

    test('a gear row shows its rooms and tries, and unfolds into one line per room', () => {
        const lines = [
            {
                skillHrid: '/skills/milking',
                skillName: 'Milking',
                roomLevel: 100,
                before: 0.27,
                after: 0.274,
                delta: 0.004,
                triesBefore: 3.7,
                triesAfter: 3.65,
                affected: true,
            },
            {
                skillHrid: '/skills/cooking',
                skillName: 'Cooking',
                roomLevel: 100,
                before: 0.3,
                after: 0.3,
                delta: 0,
                triesBefore: 3.33,
                triesAfter: 3.33,
                affected: false,
            },
        ];
        const container = document.createElement('div');
        const row = tableRow({
            candidate: { description: 'Cape' },
            rooms: { affected: 1, total: 2 },
            tries: 7,
            triesDelta: -0.05,
            breakdownLines: lines,
        });
        ui._renderSkillingUpgradeResults({ baseline: { clearRate: 0.5 }, results: [row] }, container);

        const tr = container.querySelector('tr[data-skilling-gold-row]');
        expect(tr.textContent).toContain('1 / 2');
        expect(tr.textContent).toContain('-0.05');
        tr.click();
        const detail = container.querySelector('[data-skilling-gold-detail]');
        expect(detail.style.display).toBe('table-row');
        expect(detail.querySelector('[data-skill-breakdown-line="/skills/milking"]').textContent).toContain(
            '27.0% \u2192 27.4% (+0.40%)'
        );
        expect(detail.querySelector('[data-skill-breakdown-line="/skills/cooking"]').textContent).toContain(
            'unaffected \u2014 30.0% unchanged'
        );
    });
});

describe('Tune triggers', () => {
    const FIREBALL = '/abilities/fireball';
    const TARGET = '/combat_trigger_dependencies/targeted_enemy';
    const HP = '/combat_trigger_conditions/current_hp';
    const GTE = '/combat_trigger_comparators/greater_than_equal';

    beforeEach(async () => {
        game.characterId = 'me';
        game.monsters = [
            { hrid: '/monsters/cyclops', name: 'Cyclops' },
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/jerry', name: 'Jerry' },
        ];
        game.skipLevels = { '/monsters/cyclops': 120, '/monsters/mimic': 130, '/monsters/jerry': 110 };
        // Cyclops and Mimic share the Mage loadout; Jerry has none and fights in the worn gear
        game.loadoutByMonster = { '/monsters/cyclops': 3, '/monsters/mimic': 3 };
        game.loadoutNames = { 3: 'Mage' };
        game.loadoutAbilities = { 3: [null, { hrid: FIREBALL, level: 30, triggers: null }] };
        game.loadoutEquipment = {
            3: { '/equipment_types/two_hand': { hrid: '/items/rippling_trident', enhancementLevel: 5 } },
        };
        game.abilityDetailMap = {
            [FIREBALL]: {
                name: 'Fireball',
                defaultCombatTriggers: [{ dependencyHrid: TARGET, conditionHrid: HP, comparatorHrid: GTE, value: 1 }],
            },
        };
        storage.written = {};
        storage.values = {};
        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        // The section tunes the fights the Upgrade tab's scope names; these tests walk the labyrinth's
        const scopeSelect = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        scopeSelect.value = 'all';
        scopeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        game.characterId = 'me';
        game.editedDTOs = null;
        game.monsters = [];
        game.skipLevels = {};
        game.loadoutByMonster = {};
        game.loadoutNames = {};
        game.loadoutAbilities = {};
        game.loadoutEquipment = {};
        game.abilityDetailMap = {};
        game.triggerMaps = null;
        storage.values = {};
        ui.destroy();
    });

    /** What the runner hands back for the Mage loadout: Fireball held until the target has 300 HP */
    const finishedRun = () => ({
        groups: [
            {
                key: 'loadout:3',
                name: 'Mage',
                fights: [
                    {
                        monsterHrid: '/monsters/cyclops',
                        monsterName: 'Cyclops',
                        roomLevel: 120,
                        winRate: 0.5,
                        tunedWinRate: 0.8,
                    },
                    {
                        monsterHrid: '/monsters/mimic',
                        monsterName: 'Mimic',
                        roomLevel: 130,
                        winRate: 0.9,
                        tunedWinRate: 0.9,
                    },
                ],
                baselineAttempts: 3.11,
                tunedAttempts: 2.36,
                result: {
                    changes: [
                        {
                            key: `player1|abilities|${FIREBALL}|0`,
                            slotType: 'abilities',
                            itemHrid: FIREBALL,
                            itemName: 'Fireball',
                            rowIndex: 0,
                            dependencyHrid: TARGET,
                            conditionHrid: HP,
                            comparatorHrid: GTE,
                            from: 1,
                            to: 300,
                            deltaScore: 0.75,
                            se: 0.1,
                        },
                    ],
                    rejected: [],
                    unused: [],
                    combined: { deltaScore: 0.75, se: 0.08, seeds: 8 },
                    reliable: true,
                },
            },
        ],
        simCount: 1234,
        stopped: false,
        precision: 'standard',
        include: 'both',
        minGain: 0.02,
    });
    const results = () => ui.panel.querySelector('#mwi-labsim-trigger-results');
    const status = () => ui.panel.querySelector('#mwi-labsim-status').textContent;

    test('the Tune triggers help says only abilities are tuned, never that a food or drink fires', () => {
        const help = ui.panel.querySelector('#mwi-labsim-trigger-header').getAttribute('title');
        expect(help).not.toMatch(/food or drink fires/);
        expect(help).toContain('only abilities are tuned');
    });

    test('opening the section lists one checkbox per loadout, ticked, with the cost before any run', async () => {
        ui.panel.querySelector('#mwi-labsim-trigger-header').click();
        await settle();
        const boxes = [...ui.panel.querySelectorAll('[data-lab-trigger-group]')];
        expect(boxes.map((b) => [b.dataset.labTriggerGroup, b.checked])).toEqual([
            ['loadout:3', true],
            ['current', true],
        ]);
        expect(ui.panel.querySelector('#mwi-labsim-trigger-loadouts').textContent).toContain('Current gear');
        expect(ui.panel.querySelector('#mwi-labsim-trigger-estimate').textContent).toMatch(/About [\d,]+ fight sims/);
    });

    test('switching back to the upgrade tab relists the loadouts of an open section', async () => {
        ui.panel.querySelector('#mwi-labsim-trigger-header').click();
        await settle();
        const list = () => ui.panel.querySelector('#mwi-labsim-trigger-loadouts').textContent;
        expect(list()).toContain('Mage');
        ui._switchTab('configure');
        game.loadoutNames = { 3: 'Healer' };
        ui._switchTab('upgrade');
        await settle();
        expect(list()).toContain('Healer');
        expect(list()).not.toContain('Mage');
    });

    test('the run groups fights by loadout and draws each change as old → new', async () => {
        const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
        // The worn gear has no tunable row here, so only Mage is ticked
        ui._triggerChoices.skipped = ['current'];
        await ui._onTuneTriggers();

        const params = spy.mock.calls[0][0];
        expect(params.groups.map((g) => [g.key, g.fights.map((f) => f.monsterName)])).toEqual([
            ['loadout:3', ['Cyclops', 'Mimic']],
        ]);
        expect(params.groups[0].fights[0].dto.equipment['/equipment_types/two_hand'].hrid).toBe(
            '/items/rippling_trident'
        );
        const text = results().textContent;
        expect(results().style.display).toBe('block');
        expect(text).toContain('Mage');
        expect(text).toContain('Fireball');
        expect(text).toMatch(/current hp ≥ 1\s*→ 300/i);
        expect(text).toContain('saves 0.75 ± 0.10 (1 SE) attempts');
        expect(text).toContain('3.11 → 2.36');
        expect(text).toContain('+30.0 pp');
        expect(text).toContain('set these values in the game by hand');
        expect(status()).toContain('1 change found');
    });

    describe('the result sits inside the section', () => {
        const body = () => ui.panel.querySelector('#mwi-labsim-trigger-body');
        const summary = () => ui.panel.querySelector('#mwi-labsim-trigger-summary');
        const run = async () => {
            vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
            ui._triggerChoices.skipped = ['current'];
            await ui._onTuneTriggers();
        };

        test('the result is drawn inside the section body, below the controls, with no cap of its own', async () => {
            await run();
            expect(body().contains(results())).toBe(true);
            expect(results().textContent).toContain('Trigger tuning');
            const children = [...body().children].map((el) => el.id);
            expect(children.indexOf('mwi-labsim-trigger-results')).toBeGreaterThan(-1);
            expect(children.at(-1)).toBe('mwi-labsim-trigger-results');
            expect(results().style.overflowY).toBe('');
            expect(results().style.maxHeight).toBe('');
            // No second container outside the section
            expect(ui.panel.querySelectorAll('#mwi-labsim-trigger-results')).toHaveLength(1);
        });

        test('collapsing the section hides the controls and the result together, and shows the summary', async () => {
            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            await settle();
            await run();
            expect(body().style.display).toBe('block');
            expect(summary().style.display).toBe('none');

            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            expect(body().style.display).toBe('none');
            expect(summary().style.display).toBe('inline');
            expect(summary().textContent).toContain('1 change found');
            // The result is still there, hidden with the controls
            expect(results().textContent).toContain('Fireball');

            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            expect(body().style.display).toBe('block');
            expect(summary().style.display).toBe('none');
        });

        test('no result yet: a collapsed header says nothing extra', async () => {
            expect(ui._triggerChoices.open).toBe(false);
            expect(summary().style.display).toBe('none');
            expect(summary().textContent).toBe('');
        });

        test('a scope change clears the result inside the section and its summary', async () => {
            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            await settle();
            await run();
            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            expect(summary().textContent).not.toBe('');

            ui._onTriggerScopeChanged();
            expect(results().innerHTML).toBe('');
            expect(results().style.display).toBe('none');
            expect(body().contains(results())).toBe(true);
            expect(summary().textContent).toBe('');
            expect(summary().style.display).toBe('none');
        });

        test('a scope change clears the result even while another run holds _upgradeRunning', async () => {
            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            await settle();
            await run();
            expect(results().innerHTML).not.toBe('');
            expect(ui._verifyLive.trigger).not.toBeNull();
            ui._verify.trigger.set('stale', { verdict: 'confirmed' });
            // An upgrade analysis, Check swaps or a skilling run is in flight
            ui._upgradeRunning = true;
            ui._onTriggerScopeChanged();
            expect(results().innerHTML).toBe('');
            expect(summary().textContent).toBe('');
            expect(ui._verifyLive.trigger).toBeNull();
            expect(ui._verify.trigger.size).toBe(0);
            ui._upgradeRunning = false;
        });

        test('the summaries: changes, none, and stopped', () => {
            const group = (changes, conditionChanges = []) => ({
                result: { changes },
                conditions: { changes: conditionChanges },
            });
            expect(summarizeLabTriggerRun({ groups: [group([{}, {}])] })).toBe('2 changes found');
            expect(summarizeLabTriggerRun({ groups: [group([{}], [{}])] })).toBe('2 changes found');
            expect(summarizeLabTriggerRun({ groups: [group([{}])] })).toBe('1 change found');
            expect(summarizeLabTriggerRun({ groups: [group([])] })).toBe('No change beat the current thresholds');
            expect(summarizeLabTriggerRun({ groups: [], stopped: true })).toBe('Stopped');
        });
    });

    test('a Stop mid-run draws nothing', async () => {
        let finish;
        vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockImplementation(
            () => new Promise((resolve) => (finish = resolve))
        );
        const running = ui._onTuneTriggers();
        await settle();
        ui.panel.querySelector('#mwi-labsim-upgrade-stop').click();
        finish(finishedRun());
        await running;
        expect(results().innerHTML).toBe('');
        expect(results().style.display).toBe('none');
        expect(status()).toContain('stopped');
        expect(ui._upgradeRunning).toBe(false);
    });

    test('a character switch mid-run draws nothing into the arriving panel', async () => {
        let finish;
        let abortSignal;
        vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockImplementation((_params, _progress, options) => {
            abortSignal = options.abortSignal;
            return new Promise((resolve) => (finish = resolve));
        });
        const running = ui._onTuneTriggers();
        await settle();
        // The switch: the old panel torn down, the next character's built
        game.characterId = 'alt';
        ui.destroy();
        ui.buildPanel();
        await settle();
        expect(abortSignal()).toBe(true);
        finish(finishedRun());
        await running;
        expect(results().innerHTML).toBe('');
        expect(status()).not.toContain('Trigger tuning');
    });

    test('the choices are remembered per character, and a pull brings them back', async () => {
        ui.panel.querySelector('#mwi-labsim-trigger-header').click();
        await settle();
        // No food/drink choice any more: the labyrinth allows none, so only abilities are tuned
        expect(ui.panel.querySelector('#mwi-labsim-trigger-include')).toBeNull();
        const box = ui.panel.querySelector('[data-lab-trigger-group="current"]');
        box.checked = false;
        box.dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();
        expect(storage.written['labSimTriggerChoices_me']).toMatchObject({
            open: true,
            include: 'abilities',
            skipped: ['current'],
        });

        storage.values['labSimTriggerChoices_me'] = { open: true, include: 'consumables', precision: 'precise' };
        await ui._adoptPulledSettings({ settings: ['labSimTriggerChoices_me'] });
        await settle();
        // A stored consumables choice (older versions) is ignored: tuning stays abilities only
        expect(ui._triggerChoices.include).toBe('abilities');
        expect(ui.panel.querySelector('#mwi-labsim-trigger-precision').value).toBe('precise');
        expect(ui.panel.querySelector('[data-lab-trigger-group="current"]').checked).toBe(true);
    });

    describe('follows the Upgrade tab�s Targets scope', () => {
        const setScope = async (mode) => {
            const select = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
            select.value = mode;
            select.dispatchEvent(new window.Event('change', { bubbles: true }));
            await settle();
        };
        const tick = async (hrid, checked) => {
            const box = ui.panel.querySelector(`[data-lab-target="${hrid}"]`);
            box.checked = checked;
            box.dispatchEvent(new window.Event('change', { bubbles: true }));
            await settle();
        };
        const list = () => ui.panel.querySelector('#mwi-labsim-trigger-loadouts').textContent;
        const estimate = () => ui.panel.querySelector('#mwi-labsim-trigger-estimate').textContent;
        const groupKeys = () =>
            [...ui.panel.querySelectorAll('[data-lab-trigger-group]')].map((b) => b.dataset.labTriggerGroup);
        const simCount = () =>
            Number(
                estimate()
                    .match(/About ([\d,]+) fight sims/)?.[1]
                    .replace(/,/g, '')
            );

        beforeEach(async () => {
            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            await settle();
        });

        test('all targets lists every loadout and fight, as before', () => {
            expect(groupKeys()).toEqual(['loadout:3', 'current']);
            expect(list()).toContain('Mage (2 fights)');
        });

        test('chosen targets keep only the ticked rooms, and the estimate shrinks with them', async () => {
            const all = simCount();
            await setScope('selected');
            // Mage fights two of the three rooms: tick one of them
            await tick('/monsters/cyclops', true);
            expect(groupKeys()).toEqual(['loadout:3']);
            expect(list()).toContain('Mage (1 fight)');
            expect(simCount()).toBeLessThan(all);
            // The results shown for other fights are gone
            expect(results().innerHTML).toBe('');
        });

        test('a loadout whose rooms are all left out disappears from the list', async () => {
            await setScope('selected');
            await tick('/monsters/jerry', true);
            expect(groupKeys()).toEqual(['current']);
            expect(list()).not.toContain('Mage');
        });

        test('a run tunes only the ticked rooms of a loadout shared by several', async () => {
            const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
            await setScope('selected');
            await tick('/monsters/mimic', true);
            await ui._onTuneTriggers();
            expect(spy.mock.calls[0][0].groups.map((g) => [g.key, g.fights.map((f) => f.monsterName)])).toEqual([
                ['loadout:3', ['Mimic']],
            ]);
        });

        test('no ticked room: the list says so and a run starts nothing', async () => {
            const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
            await setScope('selected');
            expect(list()).toContain('No target is ticked');
            expect(groupKeys()).toEqual([]);
            expect(estimate()).toBe('');
            await ui._onTuneTriggers();
            expect(spy).not.toHaveBeenCalled();
            expect(status()).toContain('No target is ticked');
            expect(ui._upgradeRunning).toBe(false);
        });

        describe('Configure fight', () => {
            beforeEach(async () => {
                game.editedDTOs = {
                    p1: {
                        hrid: 'p1',
                        equipment: {},
                        abilities: [null, { hrid: FIREBALL, level: 99, triggers: null }],
                        communityBuffLevels: {},
                        tokenUpgrades: {},
                    },
                };
                game.players = [{ hrid: 'p1', equipment: {}, abilities: [], guildShrineLevels: {} }];
                ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
                const source = ui.panel.querySelector('#mwi-labsim-level-source');
                source.value = 'skip';
                source.dispatchEvent(new window.Event('change', { bubbles: true }));
                await setScope('current');
            });

            test('lists the one fight, in the edited setup, with no loadout tick', () => {
                expect(groupKeys()).toEqual([]);
                const label = ui.panel.querySelector('[data-lab-trigger-configure]');
                expect(label.dataset.labTriggerConfigure).toBe('configure:/monsters/mimic:130');
                expect(label.textContent).toContain('Configure fight: Mimic L130');
                expect(simCount()).toBeGreaterThan(0);
            });

            test('a run tunes the edited, unsaved player, and a stale tick cannot drop the fight', async () => {
                const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                ui._triggerChoices.skipped = ['configure:/monsters/mimic:130', 'current', 'loadout:3'];
                await ui._onTuneTriggers();
                const [group] = spy.mock.calls[0][0].groups;
                expect(spy.mock.calls[0][0].groups).toHaveLength(1);
                expect(group).toMatchObject({
                    key: 'configure:/monsters/mimic:130',
                    name: 'Configure fight',
                    configure: true,
                });
                expect(group.fights).toHaveLength(1);
                expect(group.fights[0]).toMatchObject({ monsterHrid: '/monsters/mimic', roomLevel: 130 });
                expect(group.fights[0].dto.abilities[1].level).toBe(99);
                // Nothing in this section applies a result to a setup: it is show-only
                expect(results().textContent).toContain('set these values in the game by hand');
            });

            test('changing the Configure monster re-lists the fight and clears an old result', async () => {
                const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                await ui._onTuneTriggers();
                expect(results().innerHTML).not.toBe('');
                const monster = ui.panel.querySelector('#mwi-labsim-monster');
                monster.value = '/monsters/jerry';
                monster.dispatchEvent(new window.Event('change', { bubbles: true }));
                await settle();
                expect(results().innerHTML).toBe('');
                expect(ui.panel.querySelector('[data-lab-trigger-configure]').dataset.labTriggerConfigure).toBe(
                    'configure:/monsters/jerry:110'
                );
                expect(spy).toHaveBeenCalledTimes(1);
            });

            test('the run holds a copy of the edited player, not the live editor object', async () => {
                const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                await ui._onTuneTriggers();
                const { dto } = spy.mock.calls[0][0].groups[0].fights[0];
                expect(dto).not.toBe(game.editedDTOs.p1);
                game.editedDTOs.p1.abilities[1].level = 1;
                expect(dto.abilities[1].level).toBe(99);
            });

            test('a scope change while a run is in flight keeps the old result off the new list', async () => {
                let finish;
                vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockImplementation(
                    () => new Promise((resolve) => (finish = resolve))
                );
                const running = ui._onTuneTriggers();
                await settle();
                const monster = ui.panel.querySelector('#mwi-labsim-monster');
                monster.value = '/monsters/jerry';
                monster.dispatchEvent(new window.Event('change', { bubbles: true }));
                await settle();
                finish(finishedRun());
                await running;
                expect(results().innerHTML).toBe('');
                expect(status()).toContain('targets changed');
                expect(ui._upgradeRunning).toBe(false);
            });

            describe('an edit in the Configure editor', () => {
                /** An edit the editor makes without redrawing: an ability level typed into its input */
                const editLevel = () => {
                    game.editedDTOs.p1.abilities[1].level = 55;
                    ui.panel
                        .querySelector('#mwi-labsim-editor')
                        .dispatchEvent(new window.Event('change', { bubbles: true }));
                };

                test('during a run keeps the old snapshot result off the screen', async () => {
                    let finish;
                    vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockImplementation(
                        () => new Promise((resolve) => (finish = resolve))
                    );
                    const running = ui._onTuneTriggers();
                    await settle();
                    editLevel();
                    // The debounce has not fired; the run's end looks at the editor itself
                    finish(finishedRun());
                    await running;
                    expect(results().innerHTML).toBe('');
                    expect(status()).toContain('targets changed');
                });

                test('after a drawn result clears it, once the editor event is checked', async () => {
                    vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                    await ui._onTuneTriggers();
                    expect(results().innerHTML).not.toBe('');
                    editLevel();
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    expect(results().innerHTML).toBe('');
                    expect(results().style.display).toBe('none');
                });

                test('a click that changes nothing leaves the result alone', async () => {
                    vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                    await ui._onTuneTriggers();
                    ui.panel
                        .querySelector('#mwi-labsim-editor')
                        .dispatchEvent(new window.Event('click', { bubbles: true }));
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    expect(results().innerHTML).not.toBe('');
                });

                test('under All targets the saved loadouts are the input, so the result stays', async () => {
                    vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                    await setScope('all');
                    await ui._onTuneTriggers();
                    expect(results().innerHTML).not.toBe('');
                    game.editedDTOs.p1.abilities[1].level = 55;
                    expect(ui._checkEditorEdited()).toBe(true);
                    expect(results().innerHTML).not.toBe('');
                });
            });

            test('with no monster chosen the list says so and a run starts nothing', async () => {
                const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
                ui.panel.querySelector('#mwi-labsim-monster').value = '';
                await ui._onTuneTriggers();
                expect(spy).not.toHaveBeenCalled();
                expect(status()).toContain('Select a monster');
            });
        });
    });

    describe('Search new conditions', () => {
        const SELF = '/combat_trigger_dependencies/self';
        const TOUGHNESS_OFF = {
            dependencyHrid: SELF,
            conditionHrid: '/combat_trigger_conditions/toughness',
            comparatorHrid: '/combat_trigger_comparators/is_inactive',
            value: 0,
        };
        const FRENZY_ON = {
            dependencyHrid: TARGET,
            conditionHrid: '/combat_trigger_conditions/frenzy',
            comparatorHrid: '/combat_trigger_comparators/is_active',
            value: 0,
        };
        const COFFEE_OFF = {
            dependencyHrid: SELF,
            conditionHrid: '/combat_trigger_conditions/attack_coffee',
            comparatorHrid: '/combat_trigger_comparators/is_inactive',
            value: 0,
        };
        const checkbox = () => ui.panel.querySelector('#mwi-labsim-trigger-conditions');
        const estimateText = () => ui.panel.querySelector('#mwi-labsim-trigger-estimate').textContent;

        beforeEach(() => {
            game.triggerMaps = {
                dependencies: TRIAL_GAME_DATA.combatTriggerDependencyDetailMap,
                conditions: TRIAL_GAME_DATA.combatTriggerConditionDetailMap,
                comparators: TRIAL_GAME_DATA.combatTriggerComparatorDetailMap,
            };
        });

        /** A run whose condition search found a coffee trigger, on top of the Fireball threshold */
        const conditionRun = () => {
            const run = finishedRun();
            run.searchConditions = true;
            run.groups[0].conditions = {
                changes: [
                    {
                        key: 'drinks|0',
                        slotType: 'drinks',
                        slotIndex: 0,
                        itemHrid: '/items/attack_coffee',
                        itemName: 'Attack Coffee',
                        fromRows: [COFFEE_OFF],
                        toRows: [TOUGHNESS_OFF, FRENZY_ON],
                        kind: 'pair',
                        deltaScore: 0.4,
                        se: 0.1,
                    },
                ],
                rejected: [],
                combined: { deltaScore: 0.4, se: 0.09, seeds: 8, attemptsBefore: 2.36, attemptsAfter: 1.96 },
                reliable: true,
                stopped: false,
                capped: false,
                screened: 31,
                slotCount: 2,
                afterThresholds: true,
                fights: [
                    { monsterName: 'Cyclops', roomLevel: 120, winRate: 0.8, tunedWinRate: 0.95 },
                    { monsterName: 'Mimic', roomLevel: 130, winRate: 0.9, tunedWinRate: 0.9 },
                ],
            };
            return run;
        };

        test('is off by default, and ticking it adds its own cost to the estimate and is remembered', async () => {
            ui.panel.querySelector('#mwi-labsim-trigger-header').click();
            await settle();
            expect(checkbox().checked).toBe(false);
            expect(estimateText()).not.toContain('Condition search');

            checkbox().checked = true;
            checkbox().dispatchEvent(new window.Event('change', { bubbles: true }));
            await settle();
            expect(estimateText()).toMatch(/Condition search: up to [\d,]+ more fight sims/);
            expect(storage.written['labSimTriggerChoices_me']).toMatchObject({ conditions: true });
        });

        test('the run is asked for it, and the found trigger is drawn in the game wording', async () => {
            const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(conditionRun());
            ui._triggerChoices.skipped = ['current'];
            ui._triggerChoices.conditions = true;
            await ui._onTuneTriggers();

            expect(spy.mock.calls[0][0].searchConditions).toBe(true);
            const text = results().textContent;
            expect(text).toContain('New conditions');
            expect(text).toContain("Activate when: My Toughness Is Inactive AND Target Enemy's Frenzy Is Active");
            expect(text).toContain('was: Activate when: My Attack Coffee Is Inactive');
            expect(text).toContain('saves 0.40 ± 0.10 (1 SE) attempts');
            expect(text).toContain('2.36 → 1.96');
            expect(text).toContain('+15.0 pp');
            expect(status()).toContain('2 changes found');
        });

        test('unticked, the run is not asked for it', async () => {
            const spy = vi.spyOn(labTriggerOptimizer, 'runLabTriggerOptimization').mockResolvedValue(finishedRun());
            ui._triggerChoices.skipped = ['current'];
            await ui._onTuneTriggers();
            expect(spy.mock.calls[0][0].searchConditions).toBe(false);
            expect(results().textContent).not.toContain('New conditions');
        });
    });
});

describe('the all-fights Combat levels table', () => {
    const fight = (i, winRate) => ({
        monsterHrid: `/monsters/m${i}`,
        monsterName: `Monster ${i}`,
        loadoutName: 'Loadout',
        roomLevel: 100,
        winRate,
        winRateDelta: winRate - 0.5,
        applied: true,
        trials: 1000,
    });
    const gear = {
        candidate: { type: 'equipment', slot: '/equipment_types/head', description: 'Plain Helm → Fancy Helm' },
        costType: 'gold',
        cost: 1_000_000,
        fights: [fight(0, 0.6), fight(1, 0.6)],
        appliedFights: 2,
        expectedAttempts: 3.4,
        attemptsDelta: -0.6,
        attemptsDeltaNoise: 0.1,
        significant: true,
        avgWinDelta: 0.1,
        attemptsSavedPerMillion: 0.6,
        costDetail: null,
    };
    const level = (skill, label, from, to, extra) => ({
        candidate: {
            type: 'combat_level',
            slot: `combat_level|${skill}`,
            skillKey: skill,
            currentLevel: from,
            upgradeLevel: to,
            description: `${label} ${from} → ${to}`,
        },
        costType: 'gold',
        cost: null,
        fights: [fight(0, 0.7), fight(1, 0.7)],
        appliedFights: 2,
        expectedAttempts: 3,
        attemptsDelta: -1,
        attemptsDeltaNoise: 0.1,
        significant: true,
        avgWinDelta: 0.2,
        attemptsSavedPerMillion: null,
        costDetail: null,
        levelTimeHours: 10,
        primarySkills: ['attack'],
        isMainSkill: false,
        alongside: [],
        ...extra,
    });
    const analysis = (rows) => ({
        baseline: { fights: [fight(0, 0.5), fight(1, 0.5)], runClearChance: 0.25, expectedAttempts: 4 },
        results: rows,
    });
    // Defense: 10h for 2 attempts (5h each); Melee: 12h for 1 (12h each)
    const defense = () =>
        level('defenseLevel', 'Defense', 125, 130, {
            levelTimeHours: 10,
            attemptsDelta: -2,
            avgWinDelta: 0.3,
            alongside: [{ skillKey: 'attackLevel', label: 'Attack', currentLevel: 120, upgradeLevel: 123, fights: 2 }],
        });
    const melee = () => level('meleeLevel', 'Melee', 138, 143, { levelTimeHours: 12, attemptsDelta: -1 });

    let host;
    let container;
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [];
        game.skipLevels = {};
        csv.saved.length = 0;
        ui.buildPanel();
        await settle();
        host = document.createElement('div');
        container = document.createElement('div');
        host.appendChild(container);
        document.body.appendChild(host);
        ui._allFightsLevelSort = null;
        ui._allFightsSort = null;
    });
    afterEach(() => {
        host.remove();
        ui.destroy();
    });

    test('the gear row repeats its actions in the unfolded breakdown, and the name cell keeps the cue', () => {
        ui._renderAllFightsResults(analysis([gear]), container);

        const nameCell = container.querySelector('tr[data-allfights-row="0"] td:first-child');
        const detailTd = container.querySelector('[data-allfights-detail="0"] td');
        expect(nameCell.querySelectorAll('.mwi-ract-inline [data-shared-action]')).toHaveLength(1);
        expect(nameCell.querySelector('.mwi-ract-cue')).not.toBeNull();
        expect(detailTd.querySelectorAll('.mwi-ract-detail [data-shared-action]')).toHaveLength(1);
        expect(detailTd.firstElementChild.classList.contains('mwi-ract-detail')).toBe(true);
    });

    const levelRowFor = (name) =>
        [...container.querySelectorAll('tr[data-allfights-level-row]')].find((tr) => tr.textContent.includes(name));
    const levelNames = () =>
        [...container.querySelectorAll('tr[data-allfights-level-row] td:first-child')].map((td) =>
            [...td.childNodes].find((node) => node.nodeType === 3).textContent.trim()
        );

    test('level rows get a table of their own, out of the gear table', () => {
        ui._renderAllFightsResults(analysis([gear, defense(), melee()]), container);

        const gearRows = [...container.querySelectorAll('tr[data-allfights-row]')];
        expect(gearRows).toHaveLength(1);
        expect(gearRows[0].textContent).toContain('Fancy Helm');
        expect(container.querySelector('table').textContent).not.toContain('Defense 125');
        expect(container.textContent).toContain('Combat levels');
        expect([...levelNames()].sort()).toEqual(['Defense 125 → 130', 'Melee 138 → 143']);
        const headers = [...container.querySelectorAll('th[data-af-level-sort]')].map((th) => th.textContent.trim());
        expect(headers[0]).toBe('Skill');
        // No grind-time columns: a Labyrinth fight earns no combat experience to time a level by
        expect(headers).not.toEqual(expect.arrayContaining(['Level Time']));
        expect(headers).not.toEqual(expect.arrayContaining(['Hours / attempt saved']));
        expect(headers.some((h) => h.startsWith('Score'))).toBe(true);
        expect(container.textContent).not.toContain('could not be drawn');
    });

    test('the score is attempts saved and win rate, counted equally', () => {
        ui._renderAllFightsResults(analysis([defense(), melee()]), container);

        expect(container.querySelector('[data-level-hours-per]')).toBeNull();
        // % of best across two columns: Defense is best in both (100); Melee
        // saves 1 of Defense's 2 attempts and adds 0.2 of its 0.3 win rate, averaged
        const expectedMelee = ((100 * 1) / 2 + (100 * 0.2) / 0.3) / 2;
        expect(levelRowFor('Defense').querySelector('[data-level-score]').textContent).toBe('100');
        expect(levelRowFor('Melee').querySelector('[data-level-score]').textContent).toBe(
            String(Math.round(expectedMelee))
        );
        // Best score first by default
        expect(levelNames()).toEqual(['Defense 125 → 130', 'Melee 138 → 143']);
    });

    test('a row inside the sims noise scores nothing, however good its sample looks', () => {
        const lucky = level('rangedLevel', 'Ranged', 90, 95, {
            levelTimeHours: 1,
            attemptsDelta: -3,
            avgWinDelta: 0.5,
            significant: false,
        });
        ui._renderAllFightsResults(analysis([lucky, defense()]), container);

        expect(levelRowFor('Ranged').querySelector('[data-level-score]').textContent).toBe('—');
        expect(levelRowFor('Defense').querySelector('[data-level-score]').textContent).toBe('100');
        expect(levelNames()[0]).toBe('Defense 125 → 130');
    });

    test('a row that saves nothing scores nothing, and a row from before the fields existed still draws', () => {
        const flat = level('rangedLevel', 'Ranged', 90, 95, { attemptsDelta: 0.2, avgWinDelta: -0.01 });
        ui._renderAllFightsResults(analysis([flat, melee()]), container);

        expect(levelRowFor('Ranged').querySelector('[data-level-score]').textContent).toBe('—');

        const old = melee();
        delete old.levelTimeHours;
        delete old.primarySkills;
        delete old.alongside;
        ui._renderAllFightsResults(analysis([old]), container);
        expect(container.querySelector('[data-level-score]')).not.toBeNull();
        expect(container.textContent).not.toContain('could not be drawn');
    });

    test('no grind-time note: neither the weapon skill line nor the 30% intro', () => {
        ui._renderAllFightsResults(analysis([defense(), melee()]), container);

        expect(container.textContent).not.toContain('along the way');
        expect(container.textContent).not.toContain('30% of all combat XP');
        expect(container.textContent).not.toContain('Level time assumes');
    });

    test('a header click sorts the level table on its own state', () => {
        ui._renderAllFightsResults(analysis([defense(), melee()]), container);

        container.querySelector('th[data-af-level-sort="attemptsDelta"]').click();
        expect(ui._allFightsLevelSort).toEqual({ key: 'attemptsDelta', dir: 'asc' });
        expect(levelNames()).toEqual(['Defense 125 → 130', 'Melee 138 → 143']);

        container.querySelector('th[data-af-level-sort="attemptsDelta"]').click();
        expect(ui._allFightsLevelSort).toEqual({ key: 'attemptsDelta', dir: 'desc' });
        expect(levelNames()).toEqual(['Melee 138 → 143', 'Defense 125 → 130']);
        // The gear table's sort is untouched
        expect(ui._allFightsSort).toBeNull();
    });

    test('a run of only levels has no empty gear table or budget plan', () => {
        ui._renderAllFightsResults(analysis([defense(), melee()]), container);

        expect(container.querySelector('tr[data-allfights-row]')).toBeNull();
        expect(container.querySelector('th[data-af-sort]')).toBeNull();
        expect(container.querySelector('#mwi-labsim-budget')).toBeNull();
    });

    test('the budget plan never sees the level rows', () => {
        ui._allFightsBudget = 500_000_000;
        ui._allFightsBudgetText = '500m';
        try {
            ui._renderAllFightsResults(analysis([gear, defense()]), container);
            expect(container.querySelector('#mwi-labsim-budget').textContent).not.toContain('Defense');
        } finally {
            ui._allFightsBudget = 0;
            ui._allFightsBudgetText = '';
        }
    });

    test('the generated results put Export CSV in the Upgrades header row, and it does not collapse it', () => {
        const results = ui.panel.querySelector('#mwi-labsim-upgrade-results');
        const inner = document.createElement('div');
        results.appendChild(inner);
        ui._renderAllFightsResults(analysis([gear, defense()]), inner);

        const header = ui.panel.querySelector('#mwi-labsim-upgrades-header-combat');
        const button = header.querySelector('[data-csv-export]');
        expect(button?.textContent).toBe('Export CSV');
        expect(results.querySelector('[data-csv-export]')).toBeNull();
        const toggle = () => ui.panel.querySelector('#mwi-labsim-upgrades-toggle-combat').textContent;
        const before = toggle();
        button.click();
        expect(toggle()).toBe(before);
        expect(csv.saved).toHaveLength(1);
        inner.remove();
    });

    test('the CSV keeps the level rows, typed, with their score and no hours', () => {
        ui._renderAllFightsResults(analysis([gear, defense()]), container);

        container.previousElementSibling.querySelector('button').click();
        expect(csv.saved).toHaveLength(1);
        const [header, ...lines] = csv.saved[0].split(/\r?\n/).filter(Boolean);
        expect(header).toContain('Type');
        expect(header).not.toContain('Hours');
        expect(header).toContain('Combat levels score');
        const gearLine = lines.find((l) => l.includes('Fancy Helm'));
        const levelLine = lines.find((l) => l.includes('Defense 125'));
        expect(gearLine).toContain('gear');
        expect(levelLine).toContain('combat level');
        expect(levelLine.split(',').at(-1)).toBe('100');
    });

    // The CSV's Type column is read off the candidate's own type, with the game's shapes: an ability level is
    // not gear, a house room is not gear, and a checked swap's description never decides anything
    const typed = (type, description, extra = {}) => ({
        ...gear,
        candidate: { type, slot: 'x', description, ...extra },
        ...extra.row,
    });
    const csvLines = () => {
        const [, ...lines] = csv.saved[0].split(/\r?\n/).filter(Boolean);
        return Object.fromEntries(lines.map((l) => [l.split(',')[0], l.split(',')[1]]));
    };

    test('the CSV names each row its real kind, not gear for everything', () => {
        const rows = [
            typed('enhancement', 'Manticore Shield +7 → +10'),
            typed('ability_level', 'Pestilent Shot Lv62 → Lv65'),
            typed('house', 'Archery Range Lv3 → Lv4'),
            typed('ability_swap', 'Critical Aura 60 (replaces Fierce Aura, replaces Mystic Aura)'),
            typed('ability_order', 'Order: Poke → Smack'),
            typed('guild_shrine', 'Shrine of Gathering Lv2'),
            typed('tier', 'Anchorbound Plate Legs +10 → Anchorbound Plate Legs ★ +10'),
            { ...typed('labyrinth_buff', 'Damage token'), costType: 'token', tokenCost: 5 },
        ];
        ui._renderAllFightsResults(analysis([...rows, defense()]), container);
        container.previousElementSibling.querySelector('button').click();

        expect(csvLines()).toMatchObject({
            'Manticore Shield +7 → +10': 'gear',
            'Pestilent Shot Lv62 → Lv65': 'ability level',
            'Archery Range Lv3 → Lv4': 'house room',
            'Order: Poke → Smack': 'ability order',
            'Shrine of Gathering Lv2': 'guild shrine',
            'Anchorbound Plate Legs +10 → Anchorbound Plate Legs ★ +10': 'gear',
            'Damage token': 'token buff',
            'Defense 125 → 130': 'combat level',
        });
        // The description holds commas, so the CSV quotes it; read it back by prefix
        expect(csv.saved[0]).toMatch(/Critical Aura 60[^\n]*ability swap/);
    });

    test('the status line names the gear left out for changing nothing a Labyrinth fight reads', () => {
        ui._renderAllFightsResults(
            {
                ...analysis([gear]),
                skippedInert: [
                    { description: 'Advanced Ranged Charm +3 → +7', stats: 'focusTraining, rangedExperience' },
                    { description: 'Expert Task Badge +3 → +7', stats: 'taskDamage' },
                ],
                unlearnableNote: 'Not offered: Frenzy (Intelligence 60).',
            },
            container
        );
        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toContain('Frenzy (Intelligence 60)');
        const status = ui.panel.querySelector('#mwi-labsim-status').textContent;
        expect(status).toContain('Not simulated');
        expect(status).toContain('2 gear upgrades');
        expect(status).toContain('Advanced Ranged Charm +3 → +7');
        expect(status).toContain('Expert Task Badge +3 → +7');
        expect(describeInertSkips([])).toBe('');
        expect(describeInertSkips(undefined)).toBe('');
    });

    test('the CSV cost is whole coins, not float noise', () => {
        const noisy = { ...gear, cost: 125320800.00000001 };
        const noisy2 = {
            ...gear,
            candidate: { ...gear.candidate, description: 'Other Helm' },
            cost: 159984000.00000003,
        };
        const free = { ...gear, candidate: { ...gear.candidate, description: 'Free Helm' }, cost: 0 };
        ui._renderAllFightsResults(analysis([noisy, noisy2, free]), container);
        container.previousElementSibling.querySelector('button').click();

        const costOf = (name) =>
            csv.saved[0]
                .split(/\r?\n/)
                .find((l) => l.startsWith(name))
                .split(',')[2];
        expect(costOf('Plain Helm')).toBe('125320800');
        expect(costOf('Other Helm')).toBe('159984000');
        expect(costOf('Free Helm')).toBe('0');
    });
});

describe('the Ability order Include option', () => {
    const A = '/abilities/poke';
    const B = '/abilities/smack';
    const C = '/abilities/fireball';
    const SPECIAL = '/abilities/special';
    const box = (key) => ui.panel.querySelector(`[data-lab-upgrade-dimension="${key}"]`);
    const tick = (...keys) => {
        for (const el of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            el.checked = keys.includes(el.getAttribute('data-lab-upgrade-dimension'));
            el.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
    };
    const setScope = (value) => {
        const scope = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        scope.value = value;
        scope.dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    const section = () => ui.panel.querySelector('#mwi-labsim-upgrade-order');
    const abilities = (...hrids) => [SPECIAL, ...hrids].map((hrid) => ({ hrid, level: 10 }));
    const orderCandidates = (params) => params.extraCandidates.filter((c) => c.abilityOrder);

    // The raw analysis a stub returns: the current order is the keep candidate, one other order wins
    const rawOrders = (params, { winRate = 0.7, noise = 1000 } = {}) => ({
        baseline: {
            fights: params.fights.map((fight) => ({
                monsterHrid: fight.monsterHrid,
                roomLevel: fight.roomLevel,
                monsterName: fight.monsterName,
                loadoutName: fight.loadoutName,
                winRate: 0.5,
                trials: noise,
            })),
        },
        context: { fights: params.fights },
        results: [
            {
                candidate: { checkedAbilityKey: 'ability_order', order: [B, A, C] },
                fights: params.fights.map((fight) => ({
                    monsterHrid: fight.monsterHrid,
                    roomLevel: fight.roomLevel,
                    winRate,
                    trials: noise,
                    applied: true,
                })),
            },
            {
                candidate: { checkedAbilityKey: 'ability_order', keepCurrent: true, order: [A, B, C] },
                fights: params.fights.map((fight) => ({
                    monsterHrid: fight.monsterHrid,
                    roomLevel: fight.roomLevel,
                    winRate: 0.5,
                    trials: noise,
                    applied: true,
                })),
            },
        ],
    });

    let singleSpy;
    let allSpy;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/eye_watcher', name: 'Eye Watcher' },
        ];
        game.skipLevels = { '/monsters/mimic': 130, '/monsters/eye_watcher': 150 };
        game.abilityDetailMap = { [A]: { name: 'Poke' }, [B]: { name: 'Smack' }, [C]: { name: 'Fireball' } };
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [] }];
        game.editedDTOs = { p1: { hrid: 'p1', equipment: {}, abilities: abilities(A, B, C) } };

        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        ui.panel.querySelector('#mwi-labsim-level').value = '170';
        ui.panel.querySelector('#mwi-labsim-level-source').value = 'configure';
        singleSpy = vi
            .spyOn(upgradeAdvisor, 'runLabyrinthUpgradeAnalysis')
            .mockResolvedValue({ baseline: null, results: [] });
        allSpy = vi
            .spyOn(upgradeAdvisor, 'runLabyrinthAllFightsAnalysis')
            .mockImplementation(async (params) =>
                params.modes?.length ? { baseline: null, results: [] } : rawOrders(params)
            );
    });

    afterEach(() => {
        singleSpy.mockRestore();
        allSpy.mockRestore();
        game.players = [];
        game.editedDTOs = null;
        game.abilityDetailMap = {};
        game.monsters = [];
        game.skipLevels = {};
        ui.destroy();
    });

    test('is a checkbox in the Include row, right after Ability Swaps, unticked by default', () => {
        const keys = [...ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')].map((b) =>
            b.getAttribute('data-lab-upgrade-dimension')
        );
        expect(keys[keys.indexOf('ability_swap') + 1]).toBe('ability_order');
        expect(box('ability_order').checked).toBe(false);
        expect(ui.panel.querySelector('[data-lab-mode-label="ability_order"]').textContent).toContain('Ability order');
    });

    test('is remembered with the other Include boxes and comes back ticked', async () => {
        tick('equipment', 'ability_order');
        storage.written = {};
        ui._storedValues.clear();
        ui._storedValues.markAbsent('labSimUpgradeDimensions_me');
        await ui._saveUpgradeSelection();
        expect(storage.written['labSimUpgradeDimensions_me']).toEqual(['equipment', 'ability_order']);

        tick('equipment');
        storage.values = { labSimUpgradeDimensions_me: ['equipment', 'ability_order'] };
        await ui._restoreUpgradeSelection();
        expect(box('ability_order').checked).toBe(true);
        storage.values = {};
    });

    test('ticked alone on the Configure fight: one order pass, no table, the section drawn', async () => {
        tick('ability_order');
        await ui._onUpgradeAnalyze();

        expect(singleSpy).not.toHaveBeenCalled();
        expect(allSpy).toHaveBeenCalledTimes(1);
        const params = allSpy.mock.calls[0][0];
        expect(params.modes).toEqual([]);
        expect(params.fights).toHaveLength(1);
        expect(params.fights[0].loadoutName).toBe('Configure fight');
        // 3 abilities: 5 other orders plus the keep candidate
        expect(params.extraCandidates).toHaveLength(6);
        expect(params.extraCandidates.every((c) => c.abilityOrder)).toBe(true);

        expect(ui.panel.querySelector('#mwi-labsim-upgrade-results').innerHTML).toBe('');
        expect(section().style.display).toBe('block');
        const text = section().textContent;
        expect(text).toContain('Ability order');
        expect(text).toContain('Smack → Poke → Fireball');
        expect(section().querySelector('[data-order-current]')).toBeTruthy();
        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toContain('Ranked');
    });

    test('ticked beside other sets: the table run happens first and the orders stay out of its candidates', async () => {
        tick('equipment', 'ability_order');
        await ui._onUpgradeAnalyze();

        expect(singleSpy).toHaveBeenCalledTimes(1);
        const extra = singleSpy.mock.calls[0][0].extraCandidates || [];
        expect(extra.some((c) => c?.abilityOrder)).toBe(false);
        expect(allSpy).toHaveBeenCalledTimes(1);
        expect(orderCandidates(allSpy.mock.calls[0][0]).length).toBeGreaterThan(0);
        expect(section().style.display).toBe('block');
    });

    test('under All targets the pass runs over the same fights as the table', async () => {
        game.loadoutByMonster = { '/monsters/mimic': 'low', '/monsters/eye_watcher': 'high' };
        game.loadoutNames = { low: 'Low Lab', high: 'High Lab' };
        game.loadoutAbilities = { low: abilities(A, B, C), high: abilities(A, B, C) };
        setScope('all');
        tick('ability_level', 'ability_order');
        await ui._onUpgradeAnalyze();

        expect(allSpy).toHaveBeenCalledTimes(2);
        const [table, orders] = allSpy.mock.calls.map((call) => call[0]);
        expect(table.modes).toEqual(['ability_level']);
        expect(orders.modes).toEqual([]);
        expect(orders.fights.map((fight) => fight.monsterHrid)).toEqual(table.fights.map((fight) => fight.monsterHrid));
        expect(section().textContent).toContain('Ability order');
        game.loadoutByMonster = {};
        game.loadoutNames = {};
        game.loadoutAbilities = {};
    });

    test('under Chosen targets only the ticked rooms are simulated', async () => {
        game.loadoutByMonster = { '/monsters/mimic': 'low', '/monsters/eye_watcher': 'high' };
        game.loadoutNames = { low: 'Low Lab', high: 'High Lab' };
        game.loadoutAbilities = { low: abilities(A, B, C), high: abilities(A, B, C) };
        setScope('selected');
        for (const el of ui.panel.querySelectorAll('[data-lab-target]')) {
            el.checked = el.getAttribute('data-lab-target') === '/monsters/eye_watcher';
            el.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
        tick('ability_order');
        await ui._onUpgradeAnalyze();

        expect(allSpy).toHaveBeenCalledTimes(1);
        expect(allSpy.mock.calls[0][0].fights.map((fight) => fight.monsterHrid)).toEqual(['/monsters/eye_watcher']);
        game.loadoutByMonster = {};
        game.loadoutNames = {};
        game.loadoutAbilities = {};
    });

    test('unticked: no pass and no section', async () => {
        tick('equipment');
        await ui._onUpgradeAnalyze();
        expect(allSpy).not.toHaveBeenCalled();
        expect(section().style.display).toBe('none');
        expect(section().innerHTML).toBe('');
    });

    test('fewer than two ordinary abilities: nothing is simulated and the section says so', async () => {
        game.editedDTOs = { p1: { hrid: 'p1', equipment: {}, abilities: abilities(A) } };
        tick('ability_order');
        await ui._onUpgradeAnalyze();
        expect(allSpy).not.toHaveBeenCalled();
        expect(section().textContent).toContain('Nothing to reorder');
        expect(ui.panel.querySelector('#mwi-labsim-status').textContent).toContain('Nothing to reorder');
    });

    test('every order within noise, and the current order best, each say so', async () => {
        allSpy.mockImplementation(async (params) => rawOrders(params, { winRate: 0.5001, noise: 20 }));
        tick('ability_order');
        await ui._onUpgradeAnalyze();
        expect(section().textContent).toContain('within noise');
        expect(section().querySelector('[data-collapse-summary]').textContent).toContain('within noise');

        allSpy.mockImplementation(async (params) => rawOrders(params, { winRate: 0.3, noise: 1000 }));
        await ui._onUpgradeAnalyze();
        expect(section().textContent).toContain('already the best measured');
    });

    test('a noisy top with a significant second order: the verdict and summary name the second', () => {
        const order = (name, attemptsDelta, significant) => ({
            name,
            attemptsDelta,
            runClearDelta: 0.01,
            attemptsDeltaNoise: significant ? 0.1 : 5,
            significant,
        });
        const html = ui._renderLabAbilityOrderSection({
            groups: [
                {
                    loadoutName: 'L',
                    currentName: 'A → B → C',
                    orders: [order('NOISY', -3, false), order('REAL', -2, true)],
                },
            ],
        });
        expect(html).not.toContain('Every order is within noise');
        expect(html).toContain('best −2.0 attempts');
        // both measured rows stay displayed, noisy one first
        expect(html.indexOf('NOISY')).toBeLessThan(html.indexOf('REAL'));
    });

    test('a combined run does not leave the status on "Checking ability orders"', async () => {
        tick('equipment', 'ability_order');
        await ui._onUpgradeAnalyze();
        const status = ui.panel.querySelector('#mwi-labsim-status').textContent;
        expect(status).not.toContain('Checking ability orders');
        expect(status).toContain('Ranked');
    });

    describe('remembered across a reload', () => {
        const KEY = 'labSimUpgradeResults-fullkit_me';
        const reload = async () => {
            storage.values = { [KEY]: storage.written[KEY] };
            ui._upgradeOrderSection = null;
            ui._drawUpgradeAbilityOrder();
            ui.panel.querySelector('#mwi-labsim-upgrade-results').innerHTML = '';
            ui._upgradeRunStarted = false;
            await ui._restoreUpgradeResults();
        };
        afterEach(() => {
            game.rememberUpgradeResults = false;
            storage.values = {};
            delete storage.written[KEY];
        });

        test('a combined run brings its section back with the table result it saved', async () => {
            game.rememberUpgradeResults = true;
            singleSpy.mockResolvedValue({ baseline: null, results: [], marker: 'run' });
            tick('equipment', 'ability_order');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY].data.marker).toBe('run');
            expect(storage.written[KEY].orderSection.groups.length).toBeGreaterThan(0);

            await reload();
            expect(section().style.display).toBe('block');
            expect(section().textContent).toContain('Smack → Poke → Fireball');
        });

        test('a combined all-targets run brings back both the all-fights table and the section', async () => {
            game.rememberUpgradeResults = true;
            game.loadoutByMonster = { '/monsters/mimic': 'low', '/monsters/eye_watcher': 'high' };
            game.loadoutNames = { low: 'Low Lab', high: 'High Lab' };
            game.loadoutAbilities = { low: abilities(A, B, C), high: abilities(A, B, C) };
            const fightRow = (i) => ({
                monsterHrid: `/monsters/m${i}`,
                monsterName: `Monster ${i}`,
                loadoutName: 'Loadout',
                roomLevel: 100,
                winRate: 0.6,
                winRateDelta: 0.1,
                applied: true,
                trials: 1000,
            });
            const table = {
                baseline: { fights: [fightRow(0), fightRow(1)], runClearChance: 0.25, expectedAttempts: 4 },
                results: [
                    {
                        candidate: {
                            type: 'equipment',
                            slot: '/equipment_types/head',
                            description: 'Plain → Fancy Helm',
                        },
                        costType: 'gold',
                        cost: 1_000_000,
                        fights: [fightRow(0), fightRow(1)],
                        appliedFights: 2,
                        expectedAttempts: 3.4,
                        attemptsDelta: -0.6,
                        attemptsDeltaNoise: 0.1,
                        significant: true,
                        avgWinDelta: 0.1,
                        attemptsSavedPerMillion: 0.6,
                        costDetail: null,
                    },
                ],
            };
            allSpy.mockImplementation(async (params) => (params.modes?.length ? table : rawOrders(params)));
            try {
                setScope('all');
                tick('equipment', 'ability_order');
                await ui._onUpgradeAnalyze();
                expect(storage.written[KEY].data.allFights).toBe(true);
                expect(storage.written[KEY].data.results).toHaveLength(1);
                expect(storage.written[KEY].orderSection.groups.length).toBeGreaterThan(0);

                await reload();
                const results = ui.panel.querySelector('#mwi-labsim-upgrade-results');
                expect(results.querySelector('tr[data-allfights-row]').textContent).toContain('Plain → Fancy Helm');
                expect(section().style.display).toBe('block');
                expect(section().textContent).toContain('Smack → Poke → Fireball');
            } finally {
                game.loadoutByMonster = {};
                game.loadoutNames = {};
                game.loadoutAbilities = {};
            }
        });

        /** One all-fights table row over two fights, as runLabyrinthAllFightsAnalysis returns it */
        const allFightsTable = () => {
            const fightRow = (i) => ({
                monsterHrid: `/monsters/m${i}`,
                monsterName: `Monster ${i}`,
                loadoutName: 'Loadout',
                roomLevel: 100,
                winRate: 0.6,
                winRateDelta: 0.1,
                applied: true,
                trials: 1000,
            });
            return {
                baseline: { fights: [fightRow(0), fightRow(1)], runClearChance: 0.25, expectedAttempts: 4 },
                results: [
                    {
                        candidate: {
                            type: 'equipment',
                            slot: '/equipment_types/head',
                            description: 'Plain → Fancy Helm',
                        },
                        costType: 'gold',
                        cost: 1_000_000,
                        fights: [fightRow(0), fightRow(1)],
                        appliedFights: 2,
                        expectedAttempts: 3.4,
                        attemptsDelta: -0.6,
                        attemptsDeltaNoise: 0.1,
                        significant: true,
                        avgWinDelta: 0.1,
                        attemptsSavedPerMillion: 0.6,
                        costDetail: null,
                    },
                ],
            };
        };

        test('a plain all-targets run is remembered, and comes back with the remembered-run banner', async () => {
            // Only a run with the Ability order pass saved its all-fights table, so a reload after a plain
            // all-targets run brought back whichever older run was remembered; a restored all-fights table
            // also drew no banner, reading as a live result
            game.rememberUpgradeResults = true;
            allSpy.mockImplementation(async (params) => (params.modes?.length ? allFightsTable() : rawOrders(params)));
            setScope('all');
            tick('equipment');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY]?.data?.allFights).toBe(true);
            expect(storage.written[KEY].data.results).toHaveLength(1);

            await reload();
            const results = ui.panel.querySelector('#mwi-labsim-upgrade-results');
            expect(results.querySelector('tr[data-allfights-row]').textContent).toContain('Plain → Fancy Helm');
            expect(results.textContent).toContain('Showing results remembered from');
            expect(results.querySelector('[data-clear-remembered-upgrade]')).toBeTruthy();
        });

        test('a remembered read that resolves after a teardown does not land on the rebuilt panel', async () => {
            game.rememberUpgradeResults = true;
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            const saved = storage.written[KEY];
            expect(saved.orderSection.groups.length).toBeGreaterThan(0);

            let resolveRead;
            storage.pending[KEY] = new Promise((resolve) => {
                resolveRead = resolve;
            });
            const restore = ui._restoreUpgradeResults();
            // The character switch: the panel is torn down and built for the arriving character
            ui.destroy();
            game.characterId = 'alt';
            ui.buildPanel();
            await settle();
            resolveRead(saved);
            try {
                await restore;
                expect(ui._upgradeOrderSection).toBeNull();
                expect(ui._restoredUpgradeAt).toBeNull();
                expect(section().style.display).not.toBe('block');
            } finally {
                delete storage.pending[KEY];
                game.characterId = 'me';
            }
        });

        test('a stopped plain all-targets run does not replace the remembered run', async () => {
            game.rememberUpgradeResults = true;
            allSpy.mockImplementation(async (params) => {
                if (!params.modes?.length) return rawOrders(params);
                // Stop pressed during the run: the analysis returns the rows measured so far
                ui._upgradeAborted = true;
                return allFightsTable();
            });
            setScope('all');
            tick('equipment');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY]).toBeUndefined();
        });

        test('a fresh all-targets run drops the banner a restored set drew', async () => {
            allSpy.mockImplementation(async (params) => (params.modes?.length ? allFightsTable() : rawOrders(params)));
            ui._restoredUpgradeAt = Date.now();
            ui._restoredUpgradeMeta = { characterName: 'Old' };
            setScope('all');
            tick('equipment');
            await ui._onUpgradeAnalyze();
            const results = ui.panel.querySelector('#mwi-labsim-upgrade-results');
            expect(results.querySelector('tr[data-allfights-row]')).toBeTruthy();
            expect(results.textContent).not.toContain('Showing results remembered from');
        });

        test('an order-only run brings its section back, drawn with the saved collapse state', async () => {
            game.rememberUpgradeResults = true;
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY].orderSection.groups.length).toBeGreaterThan(0);
            section().querySelector('[data-collapse-key]').click();
            await settle();

            await reload();
            expect(section().querySelector('[data-collapse-key]').getAttribute('aria-expanded')).toBe('false');
            expect(ui.panel.querySelector('#mwi-labsim-upgrade-results').querySelector('table')).toBeNull();
        });

        test('an order-only run that measures nothing replaces the older section, and a reload shows its note', async () => {
            game.rememberUpgradeResults = true;
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY].orderSection.groups.length).toBeGreaterThan(0);

            allSpy.mockImplementation(async () => ({}));
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY].orderSection.noResult).toBe(true);

            await reload();
            expect(section().style.display).toBe('block');
            expect(section().textContent).toContain('no order measured');
            expect(section().textContent).not.toContain('Smack → Poke → Fireball');
        });

        test('a delayed first read does not paint an older section over a run that finished meanwhile', async () => {
            game.rememberUpgradeResults = true;
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            const older = JSON.parse(JSON.stringify(storage.written[KEY]));
            expect(older.orderSection.groups.length).toBeGreaterThan(0);

            // A fresh panel open: the read is out, no run has started, no table is drawn
            ui._upgradeOrderSection = null;
            ui._drawUpgradeAbilityOrder();
            ui.panel.querySelector('#mwi-labsim-upgrade-results').innerHTML = '';
            ui._upgradeRunStarted = false;
            let release;
            storage.pending[KEY] = new Promise((resolve) => (release = resolve));
            try {
                const restoring = ui._restoreUpgradeResults();
                // An order-only run starts and finishes (no table) while the read is out
                allSpy.mockImplementation(async () => ({}));
                await ui._onUpgradeAnalyze();
                expect(section().textContent).toContain('no order measured');
                release(older);
                await restoring;
                expect(section().textContent).toContain('no order measured');
                expect(section().textContent).not.toContain('Smack → Poke → Fireball');
            } finally {
                delete storage.pending[KEY];
            }
        });

        test('a combined run with an empty order section leaves no stale section behind', async () => {
            game.rememberUpgradeResults = true;
            singleSpy.mockResolvedValue({ baseline: null, results: [], marker: 'run' });
            tick('equipment', 'ability_order');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY].orderSection.groups.length).toBeGreaterThan(0);

            allSpy.mockImplementation(async () => ({}));
            singleSpy.mockResolvedValue({ baseline: null, results: [], marker: 'run2' });
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY].data.marker).toBe('run2');
            expect(storage.written[KEY].orderSection.groups).toEqual([]);

            await reload();
            expect(section().textContent).not.toContain('Smack → Poke → Fireball');
        });

        test('a stopped order-only run saves nothing over the older record', async () => {
            game.rememberUpgradeResults = true;
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            const before = storage.written[KEY];
            allSpy.mockImplementation(async () => {
                throw new Error('Cancelled');
            });
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY]).toBe(before);
        });

        test('with the setting off nothing is saved', async () => {
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            expect(storage.written[KEY]).toBeUndefined();
        });

        test('a payload from before the section was remembered restores without one', async () => {
            game.rememberUpgradeResults = true;
            tick('ability_order');
            await ui._onUpgradeAnalyze();
            const old = { ...storage.written[KEY], data: { results: [{}] } };
            delete old.orderSection;
            storage.written[KEY] = old;
            const render = vi.spyOn(ui, '_renderUpgradeResults').mockImplementation((data, container) => {
                container.innerHTML = '<table><tr><td>old table</td></tr></table>';
            });
            try {
                await reload();
                expect(ui.panel.querySelector('#mwi-labsim-upgrade-results').textContent).toContain('old table');
                expect(section().style.display).toBe('none');
            } finally {
                render.mockRestore();
            }
        });
    });

    test('stopped partway: nothing is drawn, as the table draws nothing for a stopped run', async () => {
        allSpy.mockImplementation(async () => {
            throw new Error('Cancelled');
        });
        tick('ability_order');
        await ui._onUpgradeAnalyze();
        expect(section().style.display).toBe('none');
        expect(section().innerHTML).toBe('');
        expect(ui._upgradeRunning).toBe(false);
    });

    test('a new run clears the previous section before simulating', async () => {
        tick('ability_order');
        await ui._onUpgradeAnalyze();
        expect(section().innerHTML).not.toBe('');
        let seen = null;
        allSpy.mockImplementation(async (params) => {
            seen = section().innerHTML;
            return rawOrders(params);
        });
        await ui._onUpgradeAnalyze();
        expect(seen).toBe('');
    });

    test('minimizing the section is remembered with the swap options and survives Show all', async () => {
        tick('ability_order');
        await ui._onUpgradeAnalyze();
        section().querySelector('[data-collapse-key]').click();
        await settle();
        expect(storage.written['labSimCheckedSwaps_me'].options.orderCollapsed).toBe(true);
        ui._drawUpgradeAbilityOrder();
        expect(section().querySelector('[data-collapse-key]').getAttribute('aria-expanded')).toBe('false');
    });

    describe('the section as drawn', () => {
        const order = (name, attemptsDelta, significant = true) => ({
            order: [name],
            name,
            attemptsDelta,
            attemptsDeltaNoise: 0.2,
            runClearDelta: -attemptsDelta / 100,
            significant,
        });
        const group = (loadoutName, orders) => ({ loadoutName, currentName: 'Smack → Poke', orders });
        const draw = (data) => {
            ui._upgradeOrderSection = data;
            ui._drawUpgradeAbilityOrder();
            return section();
        };
        const sevenOrders = () => [
            order('O1', -3),
            order('O2', -2.5),
            order('O3', -2),
            order('O4', -1.5),
            order('O5', -1),
            order('O6', -0.5, false),
            order('O7', 0.4, false),
        ];

        test('ranks by expected attempts, top five plus the current order, and Show all N', () => {
            const el = draw({ groups: [group('Lab', sevenOrders())] });
            expect([...el.querySelectorAll('th')].map((th) => th.textContent)).toEqual([
                'Order',
                'ΔExpected attempts',
                'ΔClear chance',
                'Noise',
            ]);
            expect(el.textContent).not.toContain('Per 1M');
            const names = [...el.querySelectorAll('tbody tr')].map((tr) => tr.firstChild.textContent);
            expect(names).toHaveLength(6);
            expect(names[0]).toBe('O1');
            expect(el.querySelector('[data-order-current]').textContent).toContain('Smack → Poke');

            el.querySelector('[data-order-showall]').click();
            const rows = [...section().querySelectorAll('tbody tr')];
            expect(rows).toHaveLength(8);
            expect(rows.findIndex((tr) => tr.hasAttribute('data-order-current'))).toBe(6);
            expect(section().querySelector('[data-order-showall]').textContent).toBe('Show top 5');
        });

        test('every ending says what it is', () => {
            const text = (data) => draw(data).textContent;
            expect(text({ groups: [] })).toContain('Nothing to reorder');
            expect(text({ groups: [], noResult: true })).toContain('could be measured');
            expect(text({ groups: [group('Lab', [])] })).toContain('No other order of these abilities was reached');
            expect(text({ groups: [group('Lab', [order('A', -0.3, false)])] })).toContain(
                'within noise of your current'
            );
            expect(text({ groups: [group('Lab', [order('A', 0.3), order('B', 0.5)])] })).toContain(
                'already the best measured'
            );
        });

        test('the header advertises the best significant gain, not a larger one inside the noise', () => {
            const el = draw({
                groups: [group('Low Lab', [order('A', -0.4)]), group('High Lab', [order('B', -2.5, false)])],
            });
            const summary = el.querySelector('[data-collapse-summary]').textContent;
            expect(summary).toContain('0.4');
            expect(summary).not.toContain('2.5');
        });

        test('several loadouts get one named block each', () => {
            const el = draw({ groups: [group('Low Lab', [order('A', -1)]), group('High Lab', [order('B', -2)])] });
            expect(el.querySelectorAll('table')).toHaveLength(2);
            expect(el.textContent).toContain('Low Lab');
            expect(el.textContent).toContain('High Lab');
        });
    });

    test('the estimate counts the order sims', () => {
        const without = estimateLabUpgradeSims(['equipment'], 3).sims;
        const withOrder = estimateLabUpgradeSims(['equipment', 'ability_order'], 3).sims;
        expect(withOrder).toBeGreaterThan(without);
    });
});

describe('opening the Lab Sim panel from a labyrinth tile while it is minimized', () => {
    beforeEach(async () => {
        // A remembered size gives the panel the inline height a fold must give back
        geometry.saved = { left: 120, top: 40, width: 640, height: 480 };
        geometry.wasOpen = false;
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = { '/monsters/mimic': 130 };
        ui.buildPanel();
        await settle();
    });

    afterEach(() => {
        game.monsters = [];
        game.skipLevels = {};
        ui.destroy();
    });

    const shown = (sel) => ui.panel.querySelector(sel).style.display !== 'none';
    const expectUnfolded = () => {
        expect(shown('#mwi-labsim-tabbar')).toBe(true);
        expect(ui.panel.dataset.minimized).toBe('false');
        expect(ui.panel.style.height).toBe('480px');
        expect(ui.minimizeCtl.collapsed).toBe(false);
    };

    test('a combat tile unfolds the panel and shows Configure under the tab bar', async () => {
        ui.minimizeCtl.setCollapsed(true);
        expect(ui.panel.dataset.minimized).toBe('true');
        await ui.openPreconfigured({ monsterHrid: '/monsters/mimic', roomLevel: 40 });
        expectUnfolded();
        expect(shown('#mwi-labsim-configure-content')).toBe(true);
        for (const tab of ['maxlevel', 'upgrade', 'skilling']) {
            expect(shown(`#mwi-labsim-${tab}-content`)).toBe(false);
        }
    });

    test('a skilling tile unfolds the panel and shows only the Skilling tab', async () => {
        ui.minimizeCtl.setCollapsed(true);
        await ui.openPreconfigured({ skillHrid: '/skills/cooking', roomLevel: 40 });
        expectUnfolded();
        expect(shown('#mwi-labsim-skilling-content')).toBe(true);
        for (const tab of ['configure', 'maxlevel', 'upgrade']) {
            expect(shown(`#mwi-labsim-${tab}-content`)).toBe(false);
        }
    });

    test('a panel that was never minimized is left as it was', async () => {
        await ui.openPreconfigured({ monsterHrid: '/monsters/mimic', roomLevel: 40 });
        expectUnfolded();
        expect(shown('#mwi-labsim-configure-content')).toBe(true);
        expect(shown('#mwi-labsim-skilling-content')).toBe(false);
    });
});

describe('the Lab Sim tab sections', () => {
    const SECTIONS = {
        'configure-setup': 'configure',
        'configure-editor': 'configure',
        'single-results': 'maxlevel',
        'skilling-goals': 'skilling',
    };
    const wrap = (key) => ui.panel.querySelector(`[data-lab-section="${key}"]`);
    const header = (key) => wrap(key).querySelector('[data-collapse-key]');
    const body = (key) => wrap(key).querySelector('[data-lab-section-body]');

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = { '/monsters/mimic': 130 };
        ui.buildPanel();
        await settle();
    });

    afterEach(() => {
        game.monsters = [];
        game.skipLevels = {};
        ui.destroy();
    });

    test('every tab content area scrolls as a whole and no section inside it is capped', () => {
        for (const tab of ['configure', 'maxlevel', 'upgrade', 'skilling']) {
            const content = ui.panel.querySelector(`#mwi-labsim-${tab}-content`);
            expect(content.style.overflowY).toBe('auto');
            for (const el of content.querySelectorAll('*')) {
                // A progress bar keeps its fixed height; nothing else may be capped or scroll on its own
                if (
                    el.style.height &&
                    el.closest('#mwi-labsim-progress, #mwi-labsim-upgrade-progress, #mwi-labsim-skilling-progress')
                )
                    continue;
                expect(el.style.maxHeight, el.id || el.tagName).toBe('');
                expect(el.style.overflowY, el.id || el.tagName).toBe('');
            }
        }
    });

    test('the sections exist with a header, a body and the expanded default', () => {
        for (const key of Object.keys(SECTIONS)) {
            expect(wrap(key), key).toBeTruthy();
            expect(header(key).getAttribute('aria-expanded')).toBe('true');
            expect(body(key).style.display).not.toBe('none');
            expect(ui.panel.querySelector(`#mwi-labsim-${SECTIONS[key]}-content`).contains(wrap(key))).toBe(true);
        }
    });

    test('collapsing hides the body, shows a one-line summary and is saved', async () => {
        header('single-results').click();
        await settle();
        expect(header('single-results').getAttribute('aria-expanded')).toBe('false');
        expect(body('single-results').style.display).toBe('none');
        const summary = header('single-results').querySelector('[data-collapse-summary]');
        expect(summary.style.display).toBe('inline');
        expect(summary.textContent).toBe('no results yet');
        expect(storage.written['labSimCheckedSwaps_me'].options.sectionsCollapsed).toEqual({
            'lab:single-results': true,
        });

        header('single-results').click();
        expect(body('single-results').style.display).not.toBe('none');
        expect(storage.written['labSimCheckedSwaps_me'].options.sectionsCollapsed).toEqual({});
    });

    test('the summary follows the body: a result drawn while collapsed shows as its first line', async () => {
        header('single-results').click();
        ui.panel.querySelector('#mwi-labsim-results').innerHTML = '<div>Cleared 7 of 10 fights</div><div>more</div>';
        await settle();
        expect(header('single-results').querySelector('[data-collapse-summary]').textContent).toContain(
            'Cleared 7 of 10'
        );
    });

    test('the state survives a redraw of the section content and a rebuilt-options restore', async () => {
        header('single-results').click();
        ui.panel.querySelector('#mwi-labsim-results').innerHTML = '<div>first</div>';
        ui.panel.querySelector('#mwi-labsim-results').innerHTML = '<div>second</div>';
        expect(body('single-results').style.display).toBe('none');
        // A result container setting its own display does not reopen a collapsed section
        ui.panel.querySelector('#mwi-labsim-results').style.display = 'block';
        expect(body('single-results').style.display).toBe('none');

        // A restore (or a sync pull) replaces the options object: the headers follow it
        storage.values = {
            labSimCheckedSwaps_me: {
                combat: [],
                skilling: [],
                options: { sectionsCollapsed: { 'lab:configure-editor': true } },
            },
        };
        await ui._restoreCheckedSwaps({ replace: true });
        expect(header('configure-editor').getAttribute('aria-expanded')).toBe('false');
        expect(body('configure-editor').style.display).toBe('none');
        expect(header('single-results').getAttribute('aria-expanded')).toBe('true');
        expect(body('single-results').style.display).not.toBe('none');
        storage.values = {};
    });

    test('collapsing a section while the stored queues are still loading keeps them, and keeps the collapse', async () => {
        ui.destroy();
        const stored = {
            combat: [{ hrid: '/items/sinister_cape', level: 7 }],
            skilling: [{ hrid: '/items/sinister_cape', level: 3 }],
            options: { orderShowAll: true, sectionsCollapsed: { 'lab:configure-editor': true } },
        };
        let resolveRead;
        storage.pending['labSimCheckedSwaps_me'] = new Promise((resolve) => {
            resolveRead = resolve;
        });
        delete storage.written['labSimCheckedSwaps_me'];
        ui.buildPanel();
        await settle();

        header('single-results').click();
        ui.panel.querySelector('#mwi-labsim-swap-all-combat').click();
        await settle();
        // Nothing was written over the unread queues
        expect(storage.written['labSimCheckedSwaps_me']).toBeUndefined();

        resolveRead(stored);
        await settle();
        delete storage.pending['labSimCheckedSwaps_me'];

        expect(ui._checkedSwaps.combat).toEqual([{ hrid: '/items/sinister_cape', level: 7 }]);
        expect(ui._checkedSwaps.skilling).toEqual([{ hrid: '/items/sinister_cape', level: 3 }]);
        expect(header('single-results').getAttribute('aria-expanded')).toBe('false');
        expect(header('configure-editor').getAttribute('aria-expanded')).toBe('false');
        const written = storage.written['labSimCheckedSwaps_me'];
        expect(written.combat).toEqual([{ hrid: '/items/sinister_cape', level: 7 }]);
        expect(written.skilling).toEqual([{ hrid: '/items/sinister_cape', level: 3 }]);
        expect(written.options.orderShowAll).toBe(true);
        expect(written.options.sectionsCollapsed).toEqual({ 'lab:configure-editor': true, 'lab:single-results': true });
        expect(written.options.all.combat).toBe(ui._swapOptions.all.combat);
    });

    test('collapsing a section after the stored queues are loaded saves as usual', async () => {
        await settle();
        header('single-results').click();
        await settle();
        expect(storage.written['labSimCheckedSwaps_me'].options.sectionsCollapsed).toEqual({
            'lab:single-results': true,
        });
    });

    test('Check a swap, Tune triggers and Upgrades still toggle on their own headers', () => {
        ui.panel.querySelector('#mwi-labsim-trigger-header').click();
        expect(ui._triggerChoices.open).toBe(true);
        ui.panel.querySelector('#mwi-labsim-swap-header-combat').click();
        expect(ui._swapOptions.open.combat).not.toBeNull();
        const before = ui._swapOptions.upgradesOpen.combat;
        ui.panel.querySelector('#mwi-labsim-upgrades-header-combat').click();
        expect(ui._swapOptions.upgradesOpen.combat).toBe(!before);
    });
});

describe('large token, credit and cowbell figures in the lab tables', () => {
    let container;

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        container.remove();
        ui.destroy();
    });

    const singleFight = () => ({
        baseline: { winRate: 0.5 },
        results: [
            {
                candidate: { type: 'token', description: 'Big token level' },
                costType: 'token',
                tokenCost: 12_500,
                winRate: 0.55,
                winRateDelta: 0.05,
                metricType: 'winRate',
            },
            {
                candidate: { type: 'token', description: 'Small token level' },
                costType: 'token',
                tokenCost: 40,
                winRate: 0.51,
                winRateDelta: 0.01,
                metricType: 'winRate',
            },
            {
                candidate: { type: 'community_buff', buffKey: 'experience', description: 'Experience Lv4 → Lv5' },
                costType: 'community',
                cowbellCost: 2_400_000,
                xpPerRoom: 5000,
                xpPerRoomDelta: 125,
            },
        ],
    });

    test('single fight: a token row opens to its exact tokens, a small one stays plain', () => {
        ui._renderUpgradeResults(singleFight(), container);

        const rows = [...container.querySelectorAll('tr[data-token-row]')];
        const big = rows.find((tr) => tr.textContent.includes('Big token level'));
        expect(big.textContent).toContain('12.5K');
        expect(big.textContent).not.toContain('12,500');
        const detail = container.querySelector(`[data-token-detail="${big.dataset.tokenRow}"]`);
        expect(detail.classList.contains('mwi-ract-only')).toBe(false);
        expect(detail.textContent).toContain('Tokens 12,500 tokens');
        big.click();
        expect(detail.style.display).toBe('table-row');
        // A small one has nothing more to show: its detail (if the row has actions) is only the buttons
        const small = rows.find((tr) => tr.textContent.includes('Small token level'));
        if (small) {
            expect(small.textContent).toContain('40');
            const smallDetail = container.querySelector(`[data-token-detail="${small.dataset.tokenRow}"]`);
            expect(smallDetail.querySelector('[data-exact-figures]')).toBeNull();
        }
    });

    test('single fight: the community row prints short cowbells and opens to the exact figure', () => {
        ui._renderUpgradeResults(singleFight(), container);

        const row = container.querySelector('tr[data-community-row]');
        expect(row.textContent).toContain('2.4M/min');
        const detail = container.querySelector('[data-community-detail]');
        expect(detail.textContent).toContain('Cowbells 2,400,000 per minute');
        row.click();
        expect(detail.style.display).toBe('table-row');
    });

    test('skilling: a shrine row carries the shared row actions, beside its name and in its opened row', () => {
        ui._renderSkillingUpgradeResults(
            {
                baseline: { clearRate: 0.6, xpPerRoom: 100 },
                results: [
                    {
                        candidate: { type: 'guild_shrine', description: 'Force Shrine Lv9' },
                        costType: 'guild',
                        cost: 1000,
                        tokenCost: 30,
                        clearRate: 0.65,
                        clearRateDelta: 0.05,
                    },
                ],
            },
            container
        );

        const row = container.querySelector('tr[data-skilling-exact-row^="guild"]');
        const detail = container.querySelector('[data-skilling-exact-detail^="guild"]');
        expect(row.querySelector('.mwi-ract-inline [data-shared-action="Force Shrine Lv9"]')).not.toBeNull();
        expect(detail.querySelector('.mwi-ract-detail [data-shared-action="Force Shrine Lv9"]')).not.toBeNull();
        expect(rowActions.wired).toContain(container);
    });

    test('skilling: guild credits and gold rows are short with the exact figures in an opened row', () => {
        ui._renderSkillingUpgradeResults(
            {
                baseline: { clearRate: 0.6, xpPerRoom: 100 },
                results: [
                    {
                        candidate: { type: 'guild_shrine', description: 'Shrine Lv9' },
                        costType: 'guild',
                        cost: 715_000_000,
                        tokenCost: 3_000,
                        clearRate: 0.65,
                        clearRateDelta: 0.05,
                    },
                    {
                        candidate: { type: 'skilling_gear', description: 'Pricey tool', skillKey: '/skills/cooking' },
                        costType: 'gold',
                        cost: 5_190_259_500,
                        clearRate: 0.65,
                        clearRateDelta: 0.05,
                    },
                    {
                        candidate: { type: 'skilling_gear', description: 'Unpriced tool', skillKey: '/skills/cooking' },
                        costType: 'gold',
                        cost: null,
                        clearRate: 0.65,
                        clearRateDelta: 0.05,
                    },
                ],
            },
            container
        );

        const guild = container.querySelector('tr[data-skilling-exact-row^="guild"]');
        expect(guild.textContent).toContain('715.0M');
        expect(guild.textContent).not.toContain('715,000,000');
        const guildDetail = container.querySelector('[data-skilling-exact-detail^="guild"]');
        expect(guildDetail.textContent).toContain('Cost 715,000,000 coins');
        expect(guildDetail.textContent).toContain('Tokens 3,000 guild tokens');

        const gold = [...container.querySelectorAll('tr[data-skilling-gold-row]')];
        const priced = gold.find((tr) => tr.textContent.includes('Pricey tool'));
        expect(priced.textContent).toContain('5.2B');
        const pricedDetail = container.querySelector(`[data-skilling-gold-detail="${priced.dataset.skillingGoldRow}"]`);
        expect(pricedDetail.querySelector('[data-exact-figures]').textContent).toContain('Cost 5,190,259,500 coins');
        const unpriced = gold.find((tr) => tr.textContent.includes('Unpriced tool'));
        expect(unpriced.textContent).toContain('—');
        const unpricedDetail = container.querySelector(
            `[data-skilling-gold-detail="${unpriced.dataset.skillingGoldRow}"]`
        );
        expect(unpricedDetail.querySelector('[data-exact-figures]')).toBeNull();
    });
});

describe('Lab skilling shrine rows priced on part of their bill', () => {
    test('a floor and a guess are marked in the cells, the exact detail and the CSV, a whole price is not', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const shrine = (description, costDetail) => ({
            candidate: { type: 'guild_shrine', description, guildTokenCost: 3_000 },
            costType: 'guild',
            cost: 715_000_000,
            tokenCost: 3_000,
            clearRate: 0.65,
            clearRateDelta: 0.05,
            costDetail,
        });
        try {
            ui._renderSkillingUpgradeResults(
                {
                    baseline: { clearRate: 0.6, xpPerRoom: 100 },
                    results: [
                        shrine('Floor Shrine Lv9', {
                            partialCost: 'guild tokens not priced',
                            partialCostKind: 'floor',
                        }),
                        shrine('Guess Shrine Lv9', {
                            partialCost: 'guild tokens valued at an assumed exchange rate',
                            partialCostKind: 'assumed',
                        }),
                        shrine('Whole Shrine Lv9', undefined),
                    ],
                },
                container
            );

            const rows = [...container.querySelectorAll('tr[data-skilling-exact-row^="guild"]')];
            const byName = (name) => rows.find((tr) => tr.textContent.includes(name));
            const floor = byName('Floor Shrine');
            const guess = byName('Guess Shrine');
            const whole = byName('Whole Shrine');

            // Cost and Gold/1% both carry the mark, with the reason on hover
            expect(floor.querySelectorAll('[data-cost-partial]')).toHaveLength(2);
            expect(floor.querySelector('[data-cost-partial]').textContent).toContain('≥');
            expect(floor.querySelector('[data-cost-partial]').title).toContain('guild tokens not priced');
            expect(guess.querySelector('[data-cost-partial]').textContent).toContain('≈');
            expect(whole.querySelector('[data-cost-partial]')).toBeNull();
            expect(container.textContent).toContain('Cost (partial)');
            expect(container.textContent).not.toContain('could not be drawn');
        } finally {
            container.remove();
        }
    });
});

describe('Lab skilling shrine rows nothing prices', () => {
    const shrine = (description, cost) => ({
        candidate: { type: 'guild_shrine', description, guildTokenCost: 3_000 },
        costType: 'guild',
        cost,
        tokenCost: 3_000,
        clearRate: 0.65,
        clearRateDelta: 0.05,
    });
    const results = () => ({
        baseline: { clearRate: 0.6, xpPerRoom: 100 },
        results: [
            shrine('Dear Shrine Lv9', 715_000_000),
            shrine('Unpriced Shrine Lv9', null),
            shrine('Cheap Shrine Lv9', 5_000_000),
        ],
    });

    test('sorted by Cost, the row with no price comes after every priced one', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        try {
            ui._renderSkillingUpgradeResults(results(), container);
            const header = () =>
                [...container.querySelectorAll('th')].find((th) => th.textContent.trim().startsWith('Cost'));
            const names = () =>
                [...container.querySelectorAll('tr')]
                    .filter((tr) => tr.querySelector('td'))
                    .map((tr) => tr.textContent.match(/(Dear|Unpriced|Cheap) Shrine/)?.[1])
                    .filter(Boolean);
            header().click();
            if (!header().textContent.includes('▲')) header().click();
            expect(header().textContent).toContain('▲');
            expect(names()).toEqual(['Cheap', 'Dear', 'Unpriced']);
        } finally {
            container.remove();
        }
    });

    test('its card says the price is missing', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const before = ui._viewChoices;
        ui._viewChoices = { wide: 'cards', narrow: null };
        try {
            ui._renderSkillingUpgradeResults(results(), container);
            const card = (name) =>
                [...container.querySelectorAll('.mwi-ucard')].find((c) => c.textContent.includes(name));
            const state = (name) => card(name).querySelector('.mwi-ucard-state').textContent;
            expect(state('Unpriced Shrine')).not.toBe(state('Cheap Shrine'));
        } finally {
            ui._viewChoices = before;
            container.remove();
        }
    });
});

describe('Lab upgrade results as cards', () => {
    let container;

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
        storage.written = {};
        container = document.createElement('div');
        document.body.appendChild(container);
        ui._viewChoices = { wide: 'cards', narrow: null };
    });

    afterEach(() => {
        container.remove();
        window.matchMedia = undefined;
        ui.destroy();
    });

    const cards = (root = container) => [...root.querySelectorAll('.mwi-ucard')];
    const cardNames = (root = container) =>
        cards(root).map((c) => c.querySelector('.mwi-ucard-name').textContent.trim());
    const tableNames = (selector) =>
        [...container.querySelectorAll(selector)].map((tr) => tr.querySelector('td').childNodes[0].textContent.trim());

    const gold = (name, cost, delta, extra = {}) => ({
        candidate: { type: 'tier', description: name },
        costType: 'gold',
        cost,
        winRate: 0.5 + delta,
        winRateDelta: delta,
        metricType: 'winRate',
        costDetail: null,
        ...extra,
    });
    const singleFight = (rows) => ({ baseline: { winRate: 0.5 }, results: rows });
    const sevenGold = () =>
        singleFight([
            gold('Alpha', 2_000_000, 0.02),
            gold('Bravo', 5_190_259_500, 0.05),
            gold('Charlie', null, 0.01),
            gold('Delta', 0, 0.01),
            gold('Echo', -17_700_000, 0.04),
            gold('Foxtrot', 800_000, 0.005),
            gold('Golf', 900_000, 0.006),
        ]);

    test('a phone defaults to Cards and a wide window to Table; a pick is kept for its own form factor only', async () => {
        ui._viewChoices = { wide: null, narrow: null };
        ui._narrowQuery = null;
        expect(ui._labView()).toBe('table');
        window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
        expect(ui._labView()).toBe('cards');
        ui._renderUpgradeResults(sevenGold(), container);
        expect(container.querySelector('[data-card-view="table"]').textContent).toBe('Full table');
        container.querySelector('[data-card-view="table"]').click();
        expect(ui._viewChoices).toEqual({ wide: null, narrow: 'table' });
        await settle();
        expect(storage.written.labSimResultsView).toEqual({ wide: null, narrow: 'table' });
        expect(container.querySelector('table')).not.toBeNull();
        expect(cards()).toHaveLength(0);
    });

    test('card N is table row N for the single-fight gold table, top 5 then Show all', () => {
        ui._renderUpgradeResults(sevenGold(), container);
        expect(cards()).toHaveLength(5);
        const cardOrder = cardNames();
        container.querySelector('[data-card-showall]').click();
        const allCards = cardNames();
        expect(allCards).toHaveLength(7);
        expect(allCards.slice(0, 5).map((n) => n.replace(/^#\d+\s*/, ''))).toEqual(
            cardOrder.map((n) => n.replace(/^#\d+\s*/, ''))
        );
        ui._pickLabView('table');
        const rows = tableNames('tr[data-gold-row]');
        expect(allCards.map((n) => n.replace(/^#\d+\s*/, ''))).toEqual(rows);
    });

    test('unknown cost reads unknown, a credit reads as coins back, free stays free, never 0', () => {
        ui._renderUpgradeResults(sevenGold(), container);
        container.querySelector('[data-card-showall]').click();
        const text = (name) =>
            cards().find((c) => c.querySelector('.mwi-ucard-name').textContent.includes(name)).textContent;
        expect(text('Charlie')).toContain('unknown');
        expect(text('Charlie')).not.toMatch(/Cost\s*0\b/);
        expect(text('Echo')).toContain('+17.7M back');
        expect(text('Delta')).toContain('free');
        expect(text('Bravo')).toContain('5.2B');
        // The exact number is in Details with a label
        expect(text('Bravo')).toContain('Cost 5,190,259,500 coins');
        expect(
            cards()
                .find((c) => c.querySelector('.mwi-ucard-name').textContent.includes('Charlie'))
                .getAttribute('data-card-state')
        ).toBe('unpriced');
    });

    test('Rank by writes the sort a header click writes, and worst first can be put right', () => {
        ui._renderUpgradeResults(sevenGold(), container);
        const select = container.querySelector('[data-card-rank]');
        select.value = 'cost';
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        // A header click on a new column starts descending; cards say so and offer the good end
        const bar = container.querySelector('[data-card-best-first]');
        expect(bar).not.toBeNull();
        const worstFirst = cardNames().map((n) => n.replace(/^#\d+\s*/, ''));
        bar.click();
        const bestFirst = cardNames().map((n) => n.replace(/^#\d+\s*/, ''));
        expect(bestFirst).not.toEqual(worstFirst);
        expect(container.querySelector('[data-card-best-first]')).toBeNull();
    });

    test('a card holds no title attribute, and its Details hold only that row plus one closed glossary', () => {
        ui._renderUpgradeResults(sevenGold(), container);
        expect(container.querySelectorAll('.mwi-ucard [title]')).toHaveLength(0);
        const gloss = container.querySelector('[data-card-glossary]');
        expect(gloss.getAttribute('aria-expanded')).toBe('false');
        expect(gloss.textContent).toContain('What the columns mean');
    });

    test('token cards say tokens and the rate each row is measured by; community rows keep win rate blank', () => {
        ui._renderUpgradeResults(
            singleFight([
                {
                    candidate: { type: 'token', description: 'Win token' },
                    costType: 'token',
                    tokenCost: 12_500,
                    winRate: 0.55,
                    winRateDelta: 0.05,
                    metricType: 'winRate',
                },
                {
                    candidate: { type: 'token', description: 'Clear token' },
                    costType: 'token',
                    tokenCost: 0,
                    clearRate: 0.42,
                    clearRateDelta: 0.03,
                    metricType: 'clearRate',
                },
                {
                    candidate: { type: 'community_buff', description: 'XP buff' },
                    costType: 'community',
                    cowbellCost: 2_400_000,
                    xpPerRoom: 5000,
                    xpPerRoomDelta: 125,
                },
            ]),
            container
        );
        const text = (name) =>
            cards().find((c) => c.querySelector('.mwi-ucard-name').textContent.includes(name)).textContent;
        expect(text('Win token')).toContain('Win rate');
        expect(text('Win token')).toContain('12.5K');
        expect(text('Win token')).not.toMatch(/coins|free/);
        expect(text('Clear token')).toContain('Clear rate');
        expect(text('Clear token')).toContain('42.0%');
        // A token level with no recorded cost is unknown, not 0
        expect(text('Clear token')).toContain('unknown');
        expect(text('XP buff')).toContain('2.4M/min');
    });

    test('no results, and one candidate', () => {
        ui._renderUpgradeResults(singleFight([]), container);
        expect(cards()).toHaveLength(0);
        expect(ui._viewRedraws.has('single')).toBe(false);
        ui._renderUpgradeResults(singleFight([gold('Only', 1000, 0.01)]), container);
        expect(cards()).toHaveLength(1);
        expect(container.querySelector('[data-card-showall]')).toBeNull();
        expect(container.querySelector('.mwi-ucards-count').textContent).toBe('All 1');
    });

    test('a long name wraps instead of widening the card', () => {
        const long =
            'Royal Nature Robe Top +7 + Royal Nature Robe Bottoms +7 → Maelstrom Plate Body +10 + Maelstrom Plate Legs +10';
        ui._renderUpgradeResults(singleFight([gold(long, 1000, 0.01)]), container);
        expect(cardNames()[0]).toContain(long);
        expect(UPGRADE_CARD_CSS).toContain('overflow-wrap: anywhere');
    });

    test('duplicate names are two cards with their own Details', () => {
        ui._renderUpgradeResults(singleFight([gold('Same', 1000, 0.01), gold('Same', 2000, 0.02)]), container);
        const ids = cards().map((c) => c.getAttribute('data-card-id'));
        expect(new Set(ids).size).toBe(2);
    });

    test('skilling: the pick box on a card is the table’s pick, in the same state', () => {
        const analysis = {
            baseline: { clearRate: 0.6, xpPerRoom: 100 },
            results: [
                {
                    candidate: { type: 'skilling_gear', description: 'Tool A', skillKey: '/skills/cooking' },
                    costType: 'gold',
                    cost: 5_000_000,
                    clearRate: 0.65,
                    clearRateDelta: 0.05,
                },
                {
                    candidate: { type: 'skilling_gear', description: 'Tool B', skillKey: '/skills/cooking' },
                    costType: 'gold',
                    cost: 1_000,
                    clearRate: 0.7,
                    clearRateDelta: 0.1,
                },
            ],
        };
        ui._renderSkillingUpgradeResults(analysis, container);
        const boxes = [...container.querySelectorAll('.mwi-ucard input[data-skilling-pick]')];
        expect(boxes).toHaveLength(2);
        const b = boxes.find((box) => box.closest('.mwi-ucard').textContent.includes('Tool B'));
        b.click();
        expect(ui._skillingChecked).toEqual([Number(b.dataset.skillingPick)]);
        // Drawn again as the table, the same row is ticked
        ui._pickLabView('table');
        const ticked = [...container.querySelectorAll('table input[data-skilling-pick]')].filter((x) => x.checked);
        expect(ticked.map((x) => Number(x.dataset.skillingPick))).toEqual([Number(b.dataset.skillingPick)]);
        // And the checked-swaps table has no pick boxes in either view
        const other = document.createElement('div');
        document.body.appendChild(other);
        ui._viewChoices = { wide: 'cards', narrow: null };
        ui._renderSkillingUpgradeResults(analysis, other, { checked: true });
        expect(other.querySelectorAll('input[data-skilling-pick]')).toHaveLength(0);
        expect(other.querySelectorAll('.mwi-ucard')).toHaveLength(2);
        other.remove();
    });

    test('a view change redraws only a container that still holds results', () => {
        ui._renderUpgradeResults(sevenGold(), container);
        expect(cards()).toHaveLength(5);
        container.innerHTML = '<div>progress…</div>';
        ui._pickLabView('table');
        expect(container.textContent).toBe('progress…');
        expect(ui._viewRedraws.has('single')).toBe(false);
    });

    test('ability order: orders as cards, the current order a baseline, within noise marked, no per-card Verify', () => {
        ui._upgradeOrderSection = {
            groups: [
                {
                    loadoutName: 'Lab',
                    currentName: 'A > B > C',
                    orders: [
                        {
                            name: 'B > A > C',
                            order: ['b', 'a', 'c'],
                            attemptsDelta: -1.2,
                            runClearDelta: 0.03,
                            attemptsDeltaNoise: 0.2,
                            significant: true,
                        },
                        {
                            name: 'C > A > B',
                            order: ['c', 'a', 'b'],
                            attemptsDelta: -0.1,
                            runClearDelta: 0.001,
                            attemptsDeltaNoise: 0.3,
                            significant: false,
                        },
                    ],
                },
            ],
        };
        const el = ui._abilityOrderContainer();
        ui._drawUpgradeAbilityOrder();
        const orderCards = [...el.querySelectorAll('.mwi-ucard')];
        expect(orderCards.length).toBe(3);
        expect(orderCards.some((c) => c.hasAttribute('data-card-baseline'))).toBe(true);
        expect(el.textContent).toContain('within noise');
        expect(el.querySelectorAll('[data-card-verify]')).toHaveLength(0);
    });

    test('a pick a sync pull brings is adopted, and an older or empty record means the defaults', async () => {
        ui._viewChoices = { wide: null, narrow: null };
        storage.values.labSimResultsView = { wide: 'cards', narrow: 'bogus' };
        try {
            await ui._adoptPulledSettings({ settings: ['labSimResultsView'] });
            expect(ui._viewChoices).toEqual({ wide: 'cards', narrow: null });
            storage.values.labSimResultsView = 'not a record';
            await ui._loadViewChoices();
            expect(ui._viewChoices).toEqual({ wide: null, narrow: null });
        } finally {
            delete storage.values.labSimResultsView;
        }
    });
});

describe('Lab upgrade cards: the review round', () => {
    let container;
    const KEY = 'labSimUpgradeResults-fullkit_me';

    beforeEach(async () => {
        ui.buildPanel();
        await settle();
        storage.written = {};
        container = ui.panel.querySelector('#mwi-labsim-upgrade-results');
        ui._viewChoices = { wide: 'cards', narrow: null };
    });

    afterEach(() => {
        game.rememberUpgradeResults = false;
        storage.values = {};
        window.matchMedia = undefined;
        ui.destroy();
    });

    const fight = (i, winRate) => ({
        monsterHrid: `/monsters/m${i}`,
        monsterName: `Monster ${i}`,
        loadoutName: 'Loadout',
        roomLevel: 100,
        winRate,
        winRateDelta: winRate - 0.5,
        applied: true,
        trials: 1000,
    });
    const allFights = (name = 'Gear') => ({
        baseline: { fights: [fight(0, 0.5)], runClearChance: 0.5, expectedAttempts: 2 },
        results: [
            {
                candidate: { type: 'tier', description: name },
                costType: 'gold',
                cost: 1_000_000,
                fights: [fight(0, 0.6)],
                appliedFights: 1,
                expectedAttempts: 1.8,
                attemptsDelta: -0.2,
                attemptsDeltaNoise: 0.05,
                significant: true,
                avgWinDelta: 0.1,
                attemptsSavedPerMillion: 0.2,
                costDetail: null,
            },
        ],
    });
    const single = (name = 'Solo') => ({
        baseline: { winRate: 0.5 },
        results: [
            {
                candidate: { type: 'tier', description: name },
                costType: 'gold',
                cost: 1000,
                winRate: 0.55,
                winRateDelta: 0.05,
                metricType: 'winRate',
                costDetail: null,
            },
        ],
    });
    const shows = (selector) => container.querySelector(selector) !== null;

    test('the last draw owns the shared container: single, all, single', () => {
        ui._renderUpgradeResults(single(), container);
        ui._renderAllFightsResults(allFights(), container);
        ui._renderUpgradeResults(single(), container);
        ui._pickLabView('table');
        expect(shows('tr[data-gold-row]')).toBe(true);
        expect(shows('tr[data-allfights-row]')).toBe(false);
    });

    test('the last draw owns the shared container: all, single, all', () => {
        ui._renderAllFightsResults(allFights(), container);
        ui._renderUpgradeResults(single(), container);
        ui._renderAllFightsResults(allFights(), container);
        ui._pickLabView('table');
        expect(shows('tr[data-allfights-row]')).toBe(true);
        expect(shows('tr[data-gold-row]')).toBe(false);
    });

    test('all, single, then a view tap leaves the status line and Export CSV alone', () => {
        ui._renderAllFightsResults(allFights(), container);
        ui._renderUpgradeResults(single(), container);
        const status = vi.spyOn(ui, '_setStatus');
        const csv = vi.spyOn(ui, '_addCsvExport');
        ui._pickLabView('table');
        expect(shows('tr[data-gold-row]')).toBe(true);
        expect(status).not.toHaveBeenCalled();
        expect(csv).not.toHaveBeenCalled();
        // The all-fights table redrawing for a view change is quiet too
        ui._renderAllFightsResults(allFights(), container);
        status.mockClear();
        ui._pickLabView('cards');
        expect(status).not.toHaveBeenCalled();
    });

    test('checked swaps follow a view change, combat and skilling', () => {
        const combat = document.createElement('div');
        const skilling = document.createElement('div');
        document.body.append(combat, skilling);
        ui._renderAllFightsResults(allFights(), combat, { checked: true });
        ui._renderSkillingUpgradeResults(
            {
                baseline: { clearRate: 0.6, xpPerRoom: 1 },
                results: [
                    {
                        candidate: { type: 'skilling_gear', description: 'T', skillKey: '/skills/cooking' },
                        costType: 'gold',
                        cost: 10,
                        clearRate: 0.7,
                        clearRateDelta: 0.1,
                    },
                ],
            },
            skilling,
            { checked: true }
        );
        expect(combat.querySelectorAll('.mwi-ucard')).toHaveLength(1);
        ui._pickLabView('table');
        expect(combat.querySelector('table')).not.toBeNull();
        expect(combat.querySelectorAll('.mwi-ucard')).toHaveLength(0);
        expect(skilling.querySelector('table')).not.toBeNull();
        combat.remove();
        skilling.remove();
    });

    test('a view tap during a plain simulation is paid when it ends, and the switch moves at the tap', async () => {
        ui._renderUpgradeResults(single(), container);
        ui.isRunning = true;
        ui._pickLabView('table');
        expect(container.querySelector('[data-card-view="table"]').getAttribute('aria-pressed')).toBe('true');
        expect(container.querySelector('[data-card-view="cards"]').getAttribute('aria-pressed')).toBe('false');
        expect(shows('table')).toBe(false);
        ui.isRunning = false;
        await settle();
        expect(shows('table')).toBe(true);
        ui._runStarting = true;
        ui._pickLabView('cards');
        expect(shows('.mwi-ucard')).toBe(false);
        ui._runStarting = false;
        await settle();
        expect(shows('.mwi-ucard')).toBe(true);
    });

    test('an order-only run still has a switch after an earlier table', () => {
        ui._renderUpgradeResults(single(), container);
        // A new run empties the container; the earlier table registered a redraw that is now dead
        container.innerHTML = '';
        ui._upgradeOrderSection = {
            groups: [
                {
                    loadoutName: 'Lab',
                    currentName: 'A > B',
                    orders: [
                        {
                            name: 'B > A',
                            order: ['b', 'a'],
                            attemptsDelta: -1,
                            runClearDelta: 0.01,
                            attemptsDeltaNoise: 0.1,
                            significant: true,
                        },
                    ],
                },
            ],
        };
        ui._drawUpgradeAbilityOrder();
        expect(ui._abilityOrderContainer().querySelector('[data-card-view]')).not.toBeNull();
    });

    test('a pull that removes the remembered result clears it in Cards too; a fresh run is never overwritten', async () => {
        game.rememberUpgradeResults = true;
        ui._saveLabUpgradeResults(single('Remembered'), { characterName: 'Me' });
        await settle();
        storage.values = { [KEY]: storage.written[KEY] };
        container.innerHTML = '';
        ui._upgradeRunStarted = false;
        await ui._restoreUpgradeResults();
        expect(container.textContent).toContain('Remembered');
        expect(shows('.mwi-ucard')).toBe(true);
        expect(shows('table')).toBe(false);

        // Another device cleared it: the pull removes the key and the replace empties the Cards
        storage.values = {};
        await ui._restoreUpgradeResults({ replace: true });
        expect(container.querySelector('.mwi-ucard')).toBeNull();
        expect(container.querySelector('[data-upgrade-cards]')).toBeNull();

        // A fresh run drawn as cards is not painted over by a restore that was out
        ui._renderUpgradeResults(single('Fresh'), container);
        storage.values = { [KEY]: storage.written[KEY] };
        await ui._restoreUpgradeResults();
        expect(container.textContent).toContain('Fresh');
        expect(container.textContent).not.toContain('Remembered');
    });

    test('guild figures are coins, not credits', () => {
        const analysis = {
            baseline: { clearRate: 0.6, xpPerRoom: 100 },
            results: [
                {
                    candidate: { type: 'guild_shrine', description: 'Shrine Lv9' },
                    costType: 'guild',
                    cost: 715_000_000,
                    tokenCost: 3_000,
                    clearRate: 0.65,
                    clearRateDelta: 0.05,
                },
            ],
        };
        ui._renderSkillingUpgradeResults(analysis, container);
        const card = container.querySelector('.mwi-ucard').textContent;
        expect(card).toContain('Cost 715,000,000 coins');
        expect(card).toContain('Tokens 3,000 guild tokens');
        expect(container.textContent).not.toMatch(/\d credits/);
        container.querySelector('[data-card-glossary]').click();
        expect(container.querySelector('.mwi-ucards-gloss-body').textContent).not.toMatch(/Guild credits|Credits per/);
        ui._pickLabView('table');
        expect(container.textContent).not.toContain('Credits');
    });

    test('Rank by does not claim Name while the gear cards are in analysis order', () => {
        ui._allFightsSort = undefined;
        ui._renderAllFightsResults(allFights(), container);
        const select = container.querySelector('[data-card-rank]');
        expect(select.querySelector('option[selected]').textContent).toBe('Analysis order');
        select.value = 'cost';
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        expect(ui._allFightsSort).toEqual({ key: 'cost', dir: 'asc' });
        const back = container.querySelector('[data-card-rank]');
        back.value = '';
        back.dispatchEvent(new window.Event('change', { bubbles: true }));
        expect(ui._allFightsSort).toBeNull();
    });

    test('a panel rebuilt before the write lands keeps the pick', async () => {
        const storageModule = (await import('../../core/storage.js')).default;
        let release;
        const set = vi
            .spyOn(storageModule, 'set')
            .mockImplementation(() => new Promise((resolve) => (release = () => resolve(true))));
        try {
            ui._viewChoices = { wide: null, narrow: null };
            ui._pickLabView('cards');
            ui.destroy();
            ui.buildPanel();
            await settle();
            expect(ui._viewChoices.wide).toBe('cards');
        } finally {
            release?.();
            set.mockRestore();
        }
    });

    test('a missing all-fights token cost reads unknown in the table as it does on the card', () => {
        const data = allFights();
        data.results.push({
            ...data.results[0],
            candidate: { type: 'token', description: 'No cost token' },
            costType: 'token',
            cost: null,
            tokenCost: undefined,
            attemptsSavedPerHundredTokens: 0.1,
        });
        ui._viewChoices = { wide: 'table', narrow: null };
        ui._renderAllFightsResults(data, container);
        const tableCell = container.querySelector('tr[data-allfights-token-row] td:nth-child(2)').textContent.trim();
        ui._pickLabView('cards');
        const card = [...container.querySelectorAll('.mwi-ucard')].find((c) => c.textContent.includes('No cost token'));
        expect(tableCell).toBe('unknown');
        expect(card.textContent).toContain('unknown');
    });
});

/**
 * The Upgrade and Skilling tabs' number, select and tick boxes outlive a reload, per character.
 */
describe('the Lab Sim input boxes are remembered per character', () => {
    const change = (el) => el.dispatchEvent(new window.Event('change', { bubbles: true }));
    const up = (id) => ui.panel.querySelector(`#mwi-labsim-${id}`);
    const rebuild = async (tab) => {
        ui.destroy();
        ui.buildPanel();
        await settle();
        if (tab) {
            ui._switchTab(tab);
            await settle();
        }
    };
    const setBox = (el, value) => {
        el.value = value;
        change(el);
    };

    beforeEach(async () => {
        game.characterId = 'me';
        storage.written = {};
        storage.values = {};
        storage.pending = {};
        ui.buildPanel();
        await settle();
    });

    afterEach(() => {
        game.characterId = 'me';
        storage.values = {};
        storage.pending = {};
        ui.destroy();
    });

    test('Upgrade tab: saved when changed and put back, through the type select’s rewrite, by a new panel', async () => {
        up('allfights-useskip').checked = false;
        change(up('allfights-useskip'));
        setBox(up('upgrade-level-type'), 'next_multiple');
        setBox(up('upgrade-target-level'), '10');
        setBox(up('house-target-level'), '3');
        setBox(up('shrine-target-level'), '2');
        setBox(up('community-target-level'), '4');
        await settle();

        expect(storage.written.labSimUpgradeInputs_me).toEqual({
            useSkip: false,
            abilityType: 'next_multiple',
            abilityLevel: '10',
            house: '3',
            shrine: '2',
            community: '4',
            equipKind: 'breakpoints',
            equipSteps: '1',
            abilitySteps: '1',
            combatType: 'increment',
            combatBoost: '5',
            combatSteps: '1',
            houseSteps: '1',
            shrineSteps: '1',
            budget: '',
        });

        storage.values = { ...storage.written };
        await rebuild();

        expect(up('allfights-useskip').checked).toBe(false);
        expect(up('upgrade-level-type').value).toBe('next_multiple');
        expect(up('upgrade-target-level').value).toBe('10');
        // The type's own rewrite ran: hint and placeholder follow the type
        expect(up('upgrade-target-level').placeholder).not.toBe('+5');
        expect(up('house-target-level').value).toBe('3');
        expect(up('shrine-target-level').value).toBe('2');
        expect(up('community-target-level').value).toBe('4');
    });

    test('Upgrade tab: another character does not inherit them', async () => {
        storage.values = { labSimUpgradeInputs_me: { useSkip: false, house: '3' } };
        game.characterId = 'alt';
        await rebuild();
        expect(up('allfights-useskip').checked).toBe(true);
        expect(up('house-target-level').value).toBe('');
    });

    test('Upgrade tab: a record without the fields leaves the boxes alone', async () => {
        storage.values = { labSimUpgradeInputs_me: { useSkip: false } };
        await rebuild();
        expect(up('allfights-useskip').checked).toBe(false);
        expect(up('upgrade-level-type').value).toBe('increment');
        expect(up('upgrade-target-level').value).toBe('5');
        expect(up('house-target-level').value).toBe('');
        expect(ui._allFightsBudgetText).toBeUndefined();
    });

    test('Upgrade tab: values the boxes would not take now are ignored', async () => {
        storage.values = {
            labSimUpgradeInputs_me: {
                useSkip: 'yes',
                abilityType: 'bogus',
                abilityLevel: 'abc',
                house: 99999,
                shrine: -3,
                community: '1.5',
                budget: 'zzz',
            },
        };
        await rebuild();
        expect(up('allfights-useskip').checked).toBe(true);
        expect(up('upgrade-level-type').value).toBe('increment');
        expect(up('upgrade-target-level').value).toBe('5');
        expect(up('house-target-level').value).toBe('');
        expect(up('shrine-target-level').value).toBe('');
        expect(up('community-target-level').value).toBe('');
        expect(ui._allFightsBudgetText).toBeUndefined();
        expect(ui._allFightsBudget).toBeUndefined();
    });

    test('Upgrade tab: a restored budget text sets the budget the plan uses', async () => {
        storage.values = { labSimUpgradeInputs_me: { budget: '500m' } };
        await rebuild();
        expect(ui._allFightsBudgetText).toBe('500m');
        expect(ui._allFightsBudget).toBe(500_000_000);
    });

    test('Upgrade tab: the budget is saved when Plan is pressed, and not carried to another character', async () => {
        const container = document.createElement('div');
        container.innerHTML = '<input id="mwi-labsim-budget-input"><button id="mwi-labsim-budget-plan"></button>';
        const render = vi.spyOn(ui, '_renderAllFightsResults').mockImplementation(() => {});
        try {
            ui._wireBudgetPlan(container, [], {});
            container.querySelector('input').value = '2b';
            container.querySelector('button').click();
            await settle();
            expect(storage.written.labSimUpgradeInputs_me.budget).toBe('2b');
            expect(ui._allFightsBudget).toBe(2_000_000_000);
        } finally {
            render.mockRestore();
        }
        game.characterId = 'alt';
        await rebuild();
        expect(ui._allFightsBudgetText).toBeUndefined();
    });

    test('Upgrade tab: a box changed while the read was out is not put over', async () => {
        let release;
        storage.pending.labSimUpgradeInputs_me = new Promise((resolve) => {
            release = resolve;
        });
        ui.destroy();
        ui.buildPanel();
        await settle();
        setBox(up('house-target-level'), '5');
        release({ house: '3', shrine: '2' });
        await settle();
        expect(up('house-target-level').value).toBe('5');
        // Only the changed box is kept; the stored value goes on the others
        expect(up('shrine-target-level').value).toBe('2');
    });

    test('Upgrade tab: a box changed while the read was out keeps the stored values of every other box', async () => {
        let release;
        storage.values = {};
        storage.pending.labSimUpgradeInputs_me = new Promise((resolve) => {
            release = resolve;
        });
        ui.destroy();
        ui.buildPanel();
        await settle();
        setBox(up('house-target-level'), '5');
        // Held: the boxes show the template's defaults, which must not be written over the unread record
        await settle();
        expect(storage.written.labSimUpgradeInputs_me).toBeUndefined();
        release({ house: '3', shrine: '2', community: '4', abilitySteps: '3', budget: '500m' });
        await settle();
        expect(storage.written.labSimUpgradeInputs_me).toMatchObject({
            house: '5',
            shrine: '2',
            community: '4',
            abilitySteps: '3',
            budget: '500m',
        });
    });

    test('Upgrade tab: a record that could not be read is not written over', async () => {
        storage.unreadable = true;
        try {
            ui.destroy();
            ui.buildPanel();
            await settle();
            setBox(up('house-target-level'), '5');
            setBox(up('community-target-level'), '4');
            await settle();
            expect(storage.written.labSimUpgradeInputs_me).toBeUndefined();
            expect(storage.written.labSimUpgradeDimensions_me).toBeUndefined();
        } finally {
            storage.unreadable = false;
        }
    });

    test('Upgrade tab: a record found absent is written on the first change', async () => {
        await rebuild();
        setBox(up('house-target-level'), '5');
        await settle();
        expect(storage.written.labSimUpgradeInputs_me).toMatchObject({ house: '5' });
    });

    test('Skilling tab: a box changed while the read was out keeps the stored values of every other box', async () => {
        let release;
        storage.pending.labSimSkillingInputs_me = new Promise((resolve) => {
            release = resolve;
        });
        ui.destroy();
        ui.buildPanel();
        await settle();
        ui._switchTab('skilling');
        await settle();
        setBox(up('skilling-community-level'), '7');
        await settle();
        expect(storage.written.labSimSkillingInputs_me).toBeUndefined();
        release({ useSkip: false, roomLevel: '120', community: '4' });
        await settle();
        expect(storage.written.labSimSkillingInputs_me).toMatchObject({
            useSkip: false,
            roomLevel: '120',
            community: '7',
        });
    });

    test('Skilling tab: a record that could not be read is not written over', async () => {
        storage.unreadable = true;
        try {
            await rebuild('skilling');
            setBox(up('skilling-community-level'), '7');
            await settle();
            expect(storage.written.labSimSkillingInputs_me).toBeUndefined();
        } finally {
            storage.unreadable = false;
        }
    });

    test('Skilling tab: saved when changed and put back, with the Room Level box following the skip box', async () => {
        ui._switchTab('skilling');
        await settle();
        up('skilling-useskip').checked = false;
        change(up('skilling-useskip'));
        setBox(up('skilling-level'), '120');
        setBox(up('skilling-filter'), '/skills/woodcutting');
        setBox(up('skilling-community-level'), '4');
        await settle();

        expect(storage.written.labSimSkillingInputs_me).toEqual({
            useSkip: false,
            roomLevel: '120',
            skill: '/skills/woodcutting',
            community: '4',
        });

        storage.values = { ...storage.written };
        await rebuild('skilling');

        expect(up('skilling-useskip').checked).toBe(false);
        expect(up('skilling-level').disabled).toBe(false);
        expect(up('skilling-level').value).toBe('120');
        expect(up('skilling-filter').value).toBe('/skills/woodcutting');
        expect(up('skilling-community-level').value).toBe('4');
    });

    test('Skilling tab: another character, an old record and an unlisted skill leave the boxes alone', async () => {
        storage.values = {
            labSimSkillingInputs_me: { skill: '/skills/retired', roomLevel: '0', community: 'x' },
            labSimSkillingInputs_alt: { useSkip: false },
        };
        await rebuild('skilling');
        expect(up('skilling-filter').value).toBe('');
        expect(up('skilling-level').value).toBe('100');
        expect(up('skilling-community-level').value).toBe('');
        expect(up('skilling-useskip').checked).toBe(true);
        expect(up('skilling-level').disabled).toBe(true);
    });
});

/**
 * The Upgrade tab's Steps controls (Equipment kind and Steps, Ability Steps, the Combat Lv mode, number and
 * Steps, House and Shrine Steps), ported from the Combat Sim. A set offered no Steps reads as today's single
 * candidate; every box reaches the analyses and the candidate generator, and is remembered per character.
 */
describe('the Lab Sim Upgrade Steps controls', () => {
    const change = (el) => el.dispatchEvent(new window.Event('change', { bubbles: true }));
    const q = (id) => ui.panel.querySelector(`#mwi-labsim-${id}`);
    const setBox = (id, value) => {
        q(id).value = value;
        change(q(id));
    };
    const onlyDimension = (...keys) => {
        for (const box of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            box.checked = keys.includes(box.getAttribute('data-lab-upgrade-dimension'));
            change(box);
        }
    };
    const rebuild = async () => {
        ui.destroy();
        ui.buildPanel();
        await settle();
    };
    let singleSpy;

    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        storage.written = {};
        storage.values = {};
        game.characterId = 'me';
        game.monsters = [{ hrid: '/monsters/mimic', name: 'Mimic' }];
        game.skipLevels = { '/monsters/mimic': 130 };
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [], houseRooms: {}, guildShrineLevels: {} }];
        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = '/monsters/mimic';
        await ui._restoreUpgradeSelection();
        ui.panel.querySelector('#mwi-labsim-level-source').value = 'configure';
        singleSpy = vi
            .spyOn(upgradeAdvisor, 'runLabyrinthUpgradeAnalysis')
            .mockResolvedValue({ baseline: null, results: [] });
    });

    afterEach(() => {
        singleSpy.mockRestore();
        game.players = [];
        storage.values = {};
        ui.destroy();
    });

    test('every box opens on today’s single candidate, inside its own chip', () => {
        expect(q('equip-steps').value).toBe('1');
        expect(q('equip-step-kind').value).toBe('breakpoints');
        expect(q('upgrade-steps').value).toBe('1');
        expect(q('combat-level-steps').value).toBe('1');
        expect(q('combat-level-type').value).toBe('increment');
        expect(q('combat-level-boost').value).toBe('5');
        expect(q('house-steps').value).toBe('1');
        expect(q('shrine-steps').value).toBe('1');
        const within = (group, id) => ui.panel.querySelector(`[data-lab-mode-options="${group}"]`).contains(q(id));
        expect(within('equipment', 'equip-steps')).toBe(true);
        expect(within('ability_level', 'upgrade-steps')).toBe(true);
        expect(within('combat_level', 'combat-level-steps')).toBe(true);
        expect(within('house', 'house-steps')).toBe(true);
        expect(within('guild_shrine', 'shrine-steps')).toBe(true);
    });

    test('with nothing touched the analysis gets one step everywhere and the combat +5', async () => {
        onlyDimension('equipment');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[0][0]).toMatchObject({
            abilitySteps: 1,
            enhancementSteps: 1,
            enhancementStepKind: 'breakpoints',
            combatLevelType: 'increment',
            combatLevelBoost: 5,
            combatLevelSteps: 1,
            houseSteps: 1,
            guildShrineSteps: 1,
        });
    });

    test('each box reaches the single-fight analysis, and a Steps box off its set reads as 1', async () => {
        setBox('equip-steps', '3');
        setBox('equip-step-kind', 'levels');
        setBox('upgrade-steps', '4');
        setBox('combat-level-type', 'next_multiple');
        setBox('combat-level-boost', '10');
        setBox('combat-level-steps', '2');
        setBox('house-steps', '5');
        setBox('shrine-steps', '2');

        onlyDimension('equipment');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[0][0]).toMatchObject({
            enhancementSteps: 3,
            enhancementStepKind: 'levels',
            abilitySteps: 1,
            combatLevelSteps: 1,
            houseSteps: 1,
            guildShrineSteps: 1,
        });

        onlyDimension('combat_level');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[1][0]).toMatchObject({
            combatLevelType: 'next_multiple',
            combatLevelBoost: 10,
            combatLevelSteps: 2,
            enhancementSteps: 1,
        });

        onlyDimension('house');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[2][0].houseSteps).toBe(5);

        onlyDimension('guild_shrine');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[3][0].guildShrineSteps).toBe(2);

        onlyDimension('ability_level');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[4][0].abilitySteps).toBe(4);
        // An absolute Target Lv has no steps
        setBox('upgrade-level-type', 'target');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[5][0].abilitySteps).toBe(1);
    });

    test('a combined selection reads the Equipment and Ability Steps both', async () => {
        setBox('equip-steps', '2');
        setBox('upgrade-steps', '3');
        onlyDimension('equipment', 'ability_level');
        await ui._onUpgradeAnalyze();
        expect(singleSpy.mock.calls[0][0]).toMatchObject({ enhancementSteps: 2, abilitySteps: 3 });
    });

    test('Steps are clamped to 1..max and the House and Shrine ones set their Lv box aside above 1', () => {
        setBox('equip-steps', '99');
        expect(q('equip-steps').value).toBe('5');
        setBox('upgrade-steps', '0');
        expect(q('upgrade-steps').value).toBe('1');
        setBox('house-steps', '3');
        expect(q('house-target-level').disabled).toBe(true);
        setBox('house-steps', '1');
        expect(q('house-target-level').disabled).toBe(false);
        setBox('shrine-steps', '2');
        expect(q('shrine-target-level').disabled).toBe(true);
    });

    test('the Combat Lv type rewrites its own number box, and Ability Lv no longer lends its box', () => {
        setBox('combat-level-type', 'next_multiple');
        expect(q('combat-level-boost').placeholder).not.toBe('+5');
        onlyDimension('combat_level');
        expect(q('upgrade-level-group').style.display).toBe('none');
    });

    test('reaches generateCandidates through _extraDimensionCandidates, and a missing option is today’s default', () => {
        const generateSpy = vi.spyOn(upgradeAdvisor, 'generateCandidates');
        try {
            ui._extraDimensionCandidates(
                ['equipment'],
                { equipment: {}, abilities: [] },
                { itemDetailMap: {} },
                { enhancementSteps: 3, enhancementStepKind: 'levels', abilitySteps: 2, houseSteps: 4 }
            );
            expect(generateSpy.mock.calls[0][12]).toMatchObject({
                enhancementSteps: 3,
                enhancementStepKind: 'levels',
                abilitySteps: 2,
                houseSteps: 4,
            });
            ui._extraDimensionCandidates(['equipment'], { equipment: {}, abilities: [] }, { itemDetailMap: {} });
            expect(generateSpy.mock.calls[1][12]).toMatchObject({
                enhancementSteps: 1,
                enhancementStepKind: 'breakpoints',
                abilitySteps: 1,
                combatLevelSteps: 1,
                houseSteps: 1,
                guildShrineSteps: 1,
            });
        } finally {
            generateSpy.mockRestore();
        }
    });

    test('Combat Lv options give the right levels for a real skill: today by default, then steps', () => {
        const dto = { equipment: {}, abilities: [], attackLevel: 95 };
        const levelsOf = (options) =>
            ui
                ._extraDimensionCandidates(['combat_level'], dto, { itemDetailMap: {}, abilityDetailMap: {} }, options)
                .filter((c) => c.skillKey === 'attackLevel')
                .map((c) => c.upgradeLevel);
        // Today: +5, one row
        expect(levelsOf({})).toEqual([100]);
        expect(levelsOf({ combatLevelBoost: 5, combatLevelSteps: 3 })).toEqual([100, 105, 110]);
        expect(levelsOf({ combatLevelType: 'next_multiple', combatLevelBoost: 10, combatLevelSteps: 2 })).toEqual([
            100, 110,
        ]);
    });

    test('the run estimate grows with the Steps, and 1 step is the figure it always gave', () => {
        const base = estimateLabUpgradeSims(['equipment', 'combat_level'], 4).sims;
        expect(estimateLabUpgradeSims(['equipment', 'combat_level'], 4, {}).sims).toBe(base);
        expect(estimateLabUpgradeSims(['equipment', 'combat_level'], 4, { equipment: 1, combat_level: 1 }).sims).toBe(
            base
        );
        expect(estimateLabUpgradeSims(['house'], 4, { house: 3 }).sims).toBeGreaterThan(
            estimateLabUpgradeSims(['house'], 4).sims
        );
    });

    test('Upgrade tab: Use Skip Levels unticked after other boxes changed is saved too', async () => {
        storage.values = { labSimUpgradeInputs_me: { useSkip: true, equipKind: 'breakpoints', equipSteps: '1' } };
        await rebuild();
        setBox('equip-step-kind', 'levels');
        setBox('equip-steps', '2');
        await settle();
        expect(storage.written.labSimUpgradeInputs_me).toMatchObject({ equipKind: 'levels', equipSteps: '2' });
        q('allfights-useskip').checked = false;
        change(q('allfights-useskip'));
        await settle();
        expect(storage.written.labSimUpgradeInputs_me.useSkip).toBe(false);
        storage.values = { ...storage.written };
        await rebuild();
        expect(q('allfights-useskip').checked).toBe(false);
    });

    test('Use Skip Levels is saved even when a redraw after the change fails', async () => {
        storage.values = { labSimUpgradeInputs_me: { useSkip: true, equipKind: 'breakpoints', equipSteps: '1' } };
        await rebuild();
        setBox('equip-steps', '2');
        await settle();
        const redraw = vi.spyOn(ui, '_onTriggerScopeChanged').mockImplementation(() => {
            throw new Error('redraw failed');
        });
        q('allfights-useskip').checked = false;
        try {
            change(q('allfights-useskip'));
        } catch {
            /* jsdom reports a listener's throw; the save is what is under test */
        }
        await settle();
        redraw.mockRestore();
        expect(storage.written.labSimUpgradeInputs_me.useSkip).toBe(false);
        storage.values = { ...storage.written };
        await rebuild();
        expect(q('allfights-useskip').checked).toBe(false);
    });

    test('a Target Lv survives a wider scope, box and saved inputs unchanged', async () => {
        game.monsters = [
            { hrid: '/monsters/mimic', name: 'Mimic' },
            { hrid: '/monsters/ghoul', name: 'Ghoul' },
        ];
        game.skipLevels = { '/monsters/mimic': 130, '/monsters/ghoul': 140 };
        await rebuild();
        ui._switchTab('upgrade');
        q('level-source').value = 'configure';
        onlyDimension('ability_level');
        setBox('upgrade-level-type', 'target');
        setBox('upgrade-target-level', '80');
        expect(q('upgrade-target-level').value).toBe('80');
        const scope = q('upgrade-scope');
        scope.value = 'all';
        change(scope);
        await settle();
        expect(q('upgrade-level-type').disabled).toBe(false);
        expect(q('upgrade-level-type').value).toBe('target');
        expect(q('upgrade-target-level').value).toBe('80');
        expect(storage.written.labSimUpgradeInputs_me).toMatchObject({ abilityType: 'target', abilityLevel: '80' });
        expect(ui._readUpgradeSteps(new Set(['ability_level']))).toMatchObject({ abilitySteps: 1 });
    });

    test('a box is saved even when the redraw after its change fails', async () => {
        storage.values = { labSimUpgradeInputs_me: { useSkip: true, abilityType: 'increment', abilityLevel: '5' } };
        await rebuild();
        const boom = () => {
            throw new Error('redraw failed');
        };
        const tolerate = (fn) => {
            try {
                fn();
            } catch {
                /* jsdom reports a listener's throw; the save is what is under test */
            }
        };
        // The ability type select rewrites its number box through _syncAbilityLevelBox
        const sync = vi.spyOn(ui, '_syncAbilityLevelBox').mockImplementation(boom);
        q('upgrade-level-type').value = 'next_multiple';
        tolerate(() => change(q('upgrade-level-type')));
        await settle();
        sync.mockRestore();
        expect(storage.written.labSimUpgradeInputs_me.abilityType).toBe('next_multiple');
        // A dimension chip redraws through _onUpgradeSelectionChanged
        const redraw = vi.spyOn(ui, '_onUpgradeSelectionChanged').mockImplementation(boom);
        const chip = ui.panel.querySelector('[data-lab-upgrade-dimension="house"]');
        chip.checked = !chip.checked;
        tolerate(() => change(chip));
        await settle();
        redraw.mockRestore();
        expect(storage.written.labSimUpgradeDimensions_me).toContain('house');
    });

    test('Upgrade tab: a number typed but not yet left is saved and read back by a new panel', async () => {
        storage.values = { labSimUpgradeInputs_me: { useSkip: true, abilityType: 'increment', abilityLevel: '5' } };
        await rebuild();
        q('upgrade-target-level').value = '12';
        q('upgrade-target-level').dispatchEvent(new window.Event('input', { bubbles: true }));
        q('equip-steps').value = '3';
        q('equip-steps').dispatchEvent(new window.Event('input', { bubbles: true }));
        await settle();
        expect(storage.written.labSimUpgradeInputs_me).toMatchObject({ abilityLevel: '12', equipSteps: '3' });
        storage.values = { ...storage.written };
        await rebuild();
        expect(q('upgrade-target-level').value).toBe('12');
        expect(q('equip-steps').value).toBe('3');
    });

    test('Skilling tab: a Room Level typed but not yet left is saved', async () => {
        storage.values = { labSimSkillingInputs_me: { useSkip: false, roomLevel: '100' } };
        await rebuild();
        ui._switchTab('skilling');
        await settle();
        q('skilling-level').value = '250';
        q('skilling-level').dispatchEvent(new window.Event('input', { bubbles: true }));
        await settle();
        expect(storage.written.labSimSkillingInputs_me).toMatchObject({ roomLevel: '250' });
    });

    test('saved per character, put back through the same handlers, with the Lv boxes set aside', async () => {
        setBox('equip-step-kind', 'levels');
        setBox('equip-steps', '3');
        setBox('upgrade-steps', '2');
        setBox('combat-level-type', 'next_multiple');
        setBox('combat-level-boost', '10');
        setBox('combat-level-steps', '4');
        setBox('house-steps', '3');
        setBox('shrine-steps', '2');
        await settle();
        expect(storage.written.labSimUpgradeInputs_me).toMatchObject({
            equipKind: 'levels',
            equipSteps: '3',
            abilitySteps: '2',
            combatType: 'next_multiple',
            combatBoost: '10',
            combatSteps: '4',
            houseSteps: '3',
            shrineSteps: '2',
        });

        storage.values = { ...storage.written };
        await rebuild();
        expect(q('equip-step-kind').value).toBe('levels');
        expect(q('equip-steps').value).toBe('3');
        expect(q('upgrade-steps').value).toBe('2');
        expect(q('combat-level-type').value).toBe('next_multiple');
        expect(q('combat-level-boost').value).toBe('10');
        expect(q('combat-level-steps').value).toBe('4');
        expect(q('house-steps').value).toBe('3');
        expect(q('house-target-level').disabled).toBe(true);
        expect(q('shrine-steps').value).toBe('2');
        expect(q('shrine-target-level').disabled).toBe(true);

        // Another character does not inherit them
        game.characterId = 'alt';
        await rebuild();
        expect(q('equip-steps').value).toBe('1');
        expect(q('house-steps').value).toBe('1');
    });

    test('invalid remembered values are ignored, and a record without the fields leaves the defaults', async () => {
        storage.values = {
            labSimUpgradeInputs_me: {
                equipKind: 'bogus',
                equipSteps: '99',
                abilitySteps: 'abc',
                combatType: 'nope',
                combatBoost: '-4',
                combatSteps: '0',
                houseSteps: 1.5,
                shrineSteps: {},
            },
        };
        await rebuild();
        expect(q('equip-step-kind').value).toBe('breakpoints');
        expect(q('equip-steps').value).toBe('1');
        expect(q('upgrade-steps').value).toBe('1');
        expect(q('combat-level-type').value).toBe('increment');
        expect(q('combat-level-boost').value).toBe('5');
        expect(q('combat-level-steps').value).toBe('1');
        expect(q('house-steps').value).toBe('1');
        expect(q('shrine-steps').value).toBe('1');

        storage.values = { labSimUpgradeInputs_me: { useSkip: false } };
        await rebuild();
        expect(q('equip-steps').value).toBe('1');
        expect(q('combat-level-boost').value).toBe('5');
    });
});

describe('Use Skip Levels unticked reads the live room level', () => {
    const rows = [
        [
            { monsterHrid: '/monsters/a', recommendedLevel: 140, isCleared: true },
            { monsterHrid: '/monsters/a', recommendedLevel: 150.7, isCleared: false },
        ],
        [{ monsterHrid: '/monsters/b', recommendedLevel: 90, roomType: '/labyrinth_room_types/treasure' }, null],
    ];

    test('an uncleared room for the monster gives its level; cleared and treasure rooms are skipped', () => {
        expect(liveCombatRoomLevel({ roomData: rows }, '/monsters/a')).toBe(150);
        expect(liveCombatRoomLevel({ roomData: rows }, '/monsters/b')).toBe(0);
        expect(liveCombatRoomLevel({ roomData: rows }, '/monsters/c')).toBe(0);
    });

    test('no run in progress gives 0, so the caller falls back to the skip level', () => {
        expect(liveCombatRoomLevel({ roomData: null }, '/monsters/a')).toBe(0);
        expect(liveCombatRoomLevel({}, '/monsters/a')).toBe(0);
        expect(liveCombatRoomLevel(null, '/monsters/a')).toBe(0);
    });
});

describe('Lab Sim item icons (#862)', () => {
    let sprite;
    let container;
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [];
        game.skipLevels = {};
        ui.buildPanel();
        await settle();
        resetSpriteSheetCache();
        sprite = document.createElement('div');
        sprite.innerHTML = '<svg><use xlink:href="/static/media/items_sprite.test.svg#coin"></use></svg>';
        container = document.createElement('div');
        document.body.append(sprite, container);
    });
    afterEach(() => {
        ui.destroy();
        sprite.remove();
        container.remove();
        resetSpriteSheetCache();
    });
    test('gold upgrade rows and cards display each piece without changing their sort/export description', () => {
        const candidate = {
            type: 'tier',
            currentHrid: '/items/old_ring',
            upgradeHrid: '/items/new_ring',
            description: 'old_ring +7 → new_ring +9',
        };
        const analysis = {
            baseline: { winRate: 0.5 },
            results: [
                {
                    candidate,
                    costType: 'gold',
                    cost: 1000,
                    winRate: 0.6,
                    winRateDelta: 0.1,
                    metricType: 'winRate',
                    costDetail: null,
                },
            ],
        };
        for (const mode of ['table', 'cards', 'table']) {
            ui._viewChoices = { wide: mode, narrow: mode };
            ui._renderUpgradeResults(analysis, container);
            const label =
                mode === 'cards'
                    ? container.querySelector('.mwi-ucard-name')
                    : container.querySelector('[data-gold-row] td');
            expect(label.textContent).toContain(candidate.description);
            expect([...label.querySelectorAll('[data-sim-item-icon]')].map((icon) => icon.dataset.simItemIcon)).toEqual(
                ['/items/old_ring', '/items/new_ring']
            );
        }
        expect(candidate.description).toBe('old_ring +7 → new_ring +9');
    });
    test('cost details show bought, sold and unpriced items with their levels and icons', () => {
        container.innerHTML = ui._renderCostBreakdown({
            buys: [{ hrid: '/items/new_ring', name: 'New ring', enhancementLevel: 9, price: null }],
            credits: [{ hrid: '/items/old_ring', name: 'Old ring', enhancementLevel: 7, price: 50 }],
            gross: null,
        });
        expect([...container.querySelectorAll('[data-sim-item-icon]')].map((icon) => icon.dataset.simItemIcon)).toEqual(
            ['/items/new_ring', '/items/old_ring']
        );
        expect(container.textContent).toContain('Buy New ring +9 — no price found');
        expect(container.textContent).toContain('Sell Old ring +7 — 50 back');
    });
});

describe('Lab upgrade redraws: warnings, icons and shared route comparisons', () => {
    let container;
    let sprite;
    let details;
    let skills;
    let setting;
    let comparisonEnabled;
    const warningSelector = '[data-item-requirement-hrid]';
    const fixture = () => ({
        baseline: { winRate: 0.5, clearRate: 0.5 },
        results: [
            {
                candidate: {
                    type: 'tier',
                    currentHrid: '/items/old_ring',
                    upgradeHrid: '/items/new_ring',
                    upgradeLevel: 9,
                    currentLevel: 7,
                    description: 'old_ring +7 → new_ring +9',
                },
                costType: 'gold',
                cost: 1000,
                winRate: 0.6,
                winRateDelta: 0.1,
                clearRate: 0.6,
                clearRateDelta: 0.1,
                metricType: 'winRate',
                costDetail: {
                    gross: 1000,
                    net: 1000,
                    credit: 0,
                    buys: [{ hrid: '/items/new_ring', name: 'new_ring', enhancementLevel: 9, price: 1000 }],
                    credits: [],
                    sharedRoute: {
                        applied: false,
                        route: 'craft',
                        real: 900,
                        cash: 800,
                        reason: 'The craft is not known to be startable.',
                    },
                },
            },
        ],
    });
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [];
        game.skipLevels = {};
        ui.buildPanel();
        await settle();
        container = document.createElement('div');
        sprite = document.createElement('div');
        sprite.innerHTML = '<svg><use xlink:href="/static/media/items_sprite.test.svg#coin"></use></svg>';
        document.body.append(sprite, container);
        resetSpriteSheetCache();
        const dm = (await import('../../core/data-manager.js')).default;
        details = vi.spyOn(dm, 'getItemDetails').mockImplementation((hrid) => ({
            name: hrid.split('/').pop(),
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/defense', level: 95 }] },
        }));
        skills = vi.spyOn(dm, 'getSkills').mockReturnValue([{ skillHrid: '/skills/defense', level: 88 }]);
        comparisonEnabled = true;
        setting = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) =>
                key === 'upgradeAdvisor_compareRoutes' ? comparisonEnabled : fallback
            );
        ui._viewChoices = { wide: 'table', narrow: 'table' };
    });
    afterEach(() => {
        details.mockRestore();
        skills.mockRestore();
        setting.mockRestore();
        ui.destroy();
        container.remove();
        sprite.remove();
        resetSpriteSheetCache();
    });
    const renderers = [
        { label: 'single-fight', method: '_renderUpgradeResults' },
        { label: 'skilling', method: '_renderSkillingUpgradeResults' },
        { label: 'checked skilling', method: '_renderSkillingUpgradeResults', options: { checked: true } },
    ];
    test.each(renderers)(
        '$label keeps all three features together through table/card switches',
        ({ method, options }) => {
            const result = fixture();
            ui[method](result, container, options);
            for (const view of ['cards', 'table', 'cards']) {
                ui._pickLabView(view);
                expect(container.querySelector(warningSelector)?.textContent).toBe(
                    'For you: Needs Defense 95 (you: 88)'
                );
                expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
                expect(container.textContent).toContain("Advisor's own quote (Craft 900 not used)");
                expect(container.textContent).not.toContain('could not be drawn');
            }
            expect(result.results[0].cost).toBe(1000);
            expect(result.results[0].candidate.description).toBe('old_ring +7 → new_ring +9');
        }
    );
    test.each(renderers)(
        '$label does not restore a cleared wear warning after sorting',
        async ({ method, options }) => {
            ui[method](fixture(), container, options);
            skills.mockReturnValue([{ skillHrid: '/skills/defense', level: 95 }]);
            const { refreshItemRequirementWarnings } = await import('../../utils/item-requirements.js');
            refreshItemRequirementWarnings(container);
            expect(container.querySelector(warningSelector).hidden).toBe(true);
            container.querySelector('th[data-sort-key="desc"][data-table="gold"]').click();
            expect(container.querySelector(warningSelector).hidden).toBe(true);
            expect(container.textContent).not.toContain('you: 88');
        }
    );
    test.each(renderers)('$label keeps wear warnings current after changing to cards', async ({ method, options }) => {
        ui[method](fixture(), container, options);
        skills.mockReturnValue([{ skillHrid: '/skills/defense', level: 95 }]);
        const { refreshItemRequirementWarnings } = await import('../../utils/item-requirements.js');
        refreshItemRequirementWarnings(container);
        expect(container.querySelector(warningSelector).hidden).toBe(true);
        ui._pickLabView('cards');
        expect(container.querySelector(warningSelector).hidden).toBe(true);
        expect(container.textContent).not.toContain('you: 88');
    });
    test.each(renderers)(
        '$label keeps late skill data through sorting and repeated view changes',
        async ({ method, options }) => {
            const result = fixture();
            skills.mockReturnValue([]);
            ui[method](result, container, options);
            expect(container.querySelector(warningSelector).hidden).toBe(true);
            skills.mockReturnValue([{ skillHrid: '/skills/defense', level: 88 }]);
            const { refreshItemRequirementWarnings } = await import('../../utils/item-requirements.js');
            refreshItemRequirementWarnings(container);
            expect(container.querySelector(warningSelector).hidden).toBe(false);
            container.querySelector('th[data-sort-key="desc"][data-table="gold"]').click();
            expect(container.querySelector(warningSelector).hidden).toBe(false);
            for (const view of ['cards', 'table', 'cards']) {
                ui._pickLabView(view);
                expect(container.querySelector(warningSelector).hidden).toBe(false);
                expect(container.querySelector(warningSelector).textContent).toContain('Needs Defense 95 (you: 88)');
                expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
            }
        }
    );
    test.each(renderers)('$label refreshes all targets in a multi-slot swap', async ({ method, options }) => {
        const result = fixture();
        result.results[0].candidate.description = 'old_ring +7 → new_ring +9 + new_body +7 + new_legs +7';
        result.results[0].candidate.addedSlots = {
            '/equipment_types/off_hand': { hrid: '/items/new_ring', enhancementLevel: 9 },
            '/equipment_types/body': { hrid: '/items/new_body', enhancementLevel: 7 },
            '/equipment_types/legs': { hrid: '/items/new_legs', enhancementLevel: 7 },
        };
        const original = JSON.parse(JSON.stringify(result));
        ui[method](result, container, options);
        expect(container.querySelectorAll(`${warningSelector}:not([hidden])`)).toHaveLength(3);
        skills.mockReturnValue([{ skillHrid: '/skills/defense', level: 95 }]);
        const { refreshItemRequirementWarnings } = await import('../../utils/item-requirements.js');
        refreshItemRequirementWarnings(container);
        for (const view of ['cards', 'table', 'cards']) {
            ui._pickLabView(view);
            expect(container.querySelectorAll(warningSelector)).toHaveLength(3);
            expect(container.querySelectorAll(`${warningSelector}:not([hidden])`)).toHaveLength(0);
            for (const hrid of ['/items/new_ring', '/items/new_body', '/items/new_legs']) {
                expect(container.querySelector(`[data-sim-item-icon="${hrid}"]`)).not.toBeNull();
            }
        }
        expect(result).toEqual(original);
    });
    test.each(renderers)('$label hides disabled route comparisons after switching to cards', ({ method, options }) => {
        const result = fixture();
        const original = JSON.parse(JSON.stringify(result));
        ui[method](result, container, options);
        expect(container.textContent).toContain("Advisor's own quote");
        comparisonEnabled = false;
        ui._pickLabView('cards');
        expect(container.textContent).not.toContain("Advisor's own quote");
        expect(container.querySelector(warningSelector).hidden).toBe(false);
        expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
        comparisonEnabled = true;
        ui._pickLabView('table');
        expect(container.textContent).toContain("Advisor's own quote (Craft 900 not used)");
        expect(result).toEqual(original);
    });
    test.each(renderers)('$label reevaluates route opt-in on every sort without reanalyzing', ({ method, options }) => {
        const result = fixture();
        const original = JSON.parse(JSON.stringify(result));
        comparisonEnabled = false;
        ui[method](result, container, options);
        expect(container.textContent).not.toContain("Advisor's own quote");
        for (const enabled of [true, false, true]) {
            comparisonEnabled = enabled;
            container.querySelector('th[data-sort-key="desc"][data-table="gold"]').click();
            expect(container.textContent.includes("Advisor's own quote")).toBe(enabled);
            expect(container.querySelector(warningSelector).hidden).toBe(false);
            expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
        }
        expect(result).toEqual(original);
    });
    test.each(renderers)(
        '$label does not fabricate comparison data on re-enable or reprice unknown costs',
        ({ method, options }) => {
            const result = fixture();
            delete result.results[0].costDetail.sharedRoute;
            result.results[0].cost = null;
            result.results[0].costDetail.gross = null;
            result.results[0].costDetail.net = null;
            result.results[0].costDetail.buys[0].price = null;
            const original = JSON.parse(JSON.stringify(result));
            comparisonEnabled = false;
            ui[method](result, container, options);
            comparisonEnabled = true;
            for (const view of ['cards', 'table', 'cards']) {
                ui._pickLabView(view);
                expect(container.textContent).not.toContain("Advisor's own quote");
                expect(container.textContent).toContain('no price found');
                expect(container.querySelector('[data-sim-item-icon="/items/new_ring"]')).not.toBeNull();
            }
            expect(result).toEqual(original);
        }
    );
});

describe('Lab monster and ability artwork', () => {
    let sprite;
    beforeEach(async () => {
        geometry.saved = null;
        geometry.wasOpen = false;
        game.monsters = [
            { hrid: '/monsters/mimic', name: '宝箱怪' },
            { hrid: '/monsters/cyclops', name: 'Cyclops' },
        ];
        game.skipLevels = { '/monsters/mimic': 130, '/monsters/cyclops': 140 };
        resetSpriteSheetCache();
        sprite = document.createElement('div');
        sprite.innerHTML = ['combat_monsters', 'abilities', 'skills']
            .map((sheet) => `<svg><use xlink:href="/static/media/${sheet}_sprite.test.svg#seed"></use></svg>`)
            .join('');
        document.body.appendChild(sprite);
        ui.buildPanel();
        await settle();
    });
    afterEach(() => {
        ui.destroy();
        sprite.remove();
        game.monsters = [];
        game.skipLevels = {};
        vi.restoreAllMocks();
        resetSpriteSheetCache();
    });
    test('monster artwork stays only inside the dropdown while its plain label remains accessible', () => {
        const select = ui.panel.querySelector('#mwi-labsim-monster');
        expect(select.selectedOptions[0].textContent).toBe('宝箱怪');
        expect([...select.options].map((option) => option.querySelector('use')?.getAttribute('href'))).toEqual([
            '/static/media/combat_monsters_sprite.test.svg#mimic',
            '/static/media/combat_monsters_sprite.test.svg#cyclops',
        ]);
        expect(select.querySelector('button > selectedcontent')).not.toBeNull();
        const label = select.labels[0];
        expect(label.textContent).toBe('Monster');
        expect(label.children).toHaveLength(0);
        expect(select.options[select.selectedIndex].querySelector('use').getAttribute('href')).toContain('#mimic');
        select.value = '/monsters/cyclops';
        select.dispatchEvent(new Event('change'));
        expect(select.options[select.selectedIndex].querySelector('use').getAttribute('href')).toContain('#cyclops');
        expect(label.children).toHaveLength(0);
        game.monsters = [];
        ui._populateMonsters();
        expect(select.options).toHaveLength(0);
        expect(label.textContent).toBe('Monster');
        expect(label.children).toHaveLength(0);
    });
    test('unsupported rich selects keep the Monster label plain and native choices readable', () => {
        vi.stubGlobal('CSS', { supports: () => false });
        try {
            ui._populateMonsters();
            const select = ui.panel.querySelector('#mwi-labsim-monster');
            expect(select.labels[0].textContent).toBe('Monster');
            expect(select.labels[0].children).toHaveLength(0);
            expect(select.querySelector('button, svg, span')).toBeNull();
            expect([...select.options].map((option) => option.textContent)).toEqual(['宝箱怪', 'Cyclops']);
            select.value = '/monsters/cyclops';
            select.dispatchEvent(new Event('change'));
            expect(select.selectedOptions[0].textContent).toBe('Cyclops');
            expect(select.labels[0].children).toHaveLength(0);
        } finally {
            vi.unstubAllGlobals();
        }
    });
    test('target images retain monster identity, checked state and nonzero room levels on redraw', () => {
        ui._populateUpgradeTargets(['/monsters/mimic']);
        const box = ui.panel.querySelector('#mwi-labsim-target-list');
        for (let i = 0; i < 2; i++) {
            const selected = box.querySelector('[data-lab-target="/monsters/mimic"]');
            expect(selected.checked).toBe(true);
            expect(selected.parentElement.querySelector('[data-sim-entity-icon]').dataset.simEntityIcon).toBe(
                '/monsters/mimic'
            );
            expect(selected.parentElement.textContent).toContain('宝箱怪');
            expect(selected.parentElement.textContent).toContain('L130');
            ui._populateUpgradeTargets();
        }
    });
    test('simulation and failed Find Max results retain monster artwork', () => {
        ui._displaySimResults({ labyAttemptCount: 10, encounters: 7 }, '/monsters/mimic', 135, 1, Date.now(), 'p1');
        let result = ui.panel.querySelector('#mwi-labsim-results');
        expect(result.querySelector('[data-sim-entity-icon]').dataset.simEntityIcon).toBe('/monsters/mimic');
        expect(result.textContent).toContain('Level 135');
        expect(result.textContent).toContain('70.00%');
        ui._displayFindMaxResults(
            { cleared: false, maxLevel: 0, winRate: 0, threshold: 0.95, steps: 1, minLevel: 20, maxSearched: 200 },
            '/monsters/cyclops',
            Date.now()
        );
        result = ui.panel.querySelector('#mwi-labsim-results');
        expect(result.querySelector('[data-sim-entity-icon]').dataset.simEntityIcon).toBe('/monsters/cyclops');
    });
});

describe('simulator late sprite panel lifecycle', () => {
    let native;
    beforeEach(() => {
        geometry.wasOpen = false;
        game.monsters = [];
        resetSpriteSheetCache();
        ui.buildPanel();
    });
    afterEach(() => {
        ui.destroy();
        native?.remove();
        resetSpriteSheetCache();
    });
    test('show refreshes existing ability labels, hide unsubscribes, and reopen catches late assets', async () => {
        const { simEntityLabelHtml } = await import('./sim-entity-label.js');
        const { default: domObserver } = await import('../../core/dom-observer.js');
        const host = document.createElement('div');
        host.innerHTML = simEntityLabelHtml('/abilities/water_strike', 'Water Strike L75') + '<input value="91">';
        ui.panel.append(host);
        const input = host.querySelector('input');
        ui.show({ remember: false });
        ui.show({ remember: false });
        expect(domObserver.handlers.filter((h) => h.name === 'sim-icon-refresh')).toHaveLength(1);
        expect(host.querySelector('[data-sim-icon-pending]')).not.toBeNull();
        native = document.createElement('div');
        native.innerHTML = '<svg><use xlink:href="/static/media/abilities_sprite.late.svg#seed"></use></svg>';
        document.body.append(native);
        domObserver.dispatch(native);
        await Promise.resolve();
        expect(host.querySelector('use')?.getAttribute('href')).toBe(
            '/static/media/abilities_sprite.late.svg#water_strike'
        );
        expect(host.querySelector('input')).toBe(input);
        expect(input.value).toBe('91');
        host.innerHTML = simEntityLabelHtml('/items/cheese', 'Cheese');
        ui.hide({ remember: false });
        expect(domObserver.handlers.filter((h) => h.name === 'sim-icon-refresh')).toHaveLength(0);
        native.insertAdjacentHTML(
            'beforeend',
            '<svg><use href="/static/media/items_sprite.late.svg#seed"></use></svg>'
        );
        ui.show({ remember: false });
        expect(host.querySelector('[data-sim-item-icon] use')?.getAttribute('href')).toBe(
            '/static/media/items_sprite.late.svg#cheese'
        );
        ui.destroy();
        expect(domObserver.handlers.filter((h) => h.name === 'sim-icon-refresh')).toHaveLength(0);
        ui.buildPanel();
        ui.show({ remember: false });
        expect(domObserver.handlers.filter((h) => h.name === 'sim-icon-refresh')).toHaveLength(1);
    });
});

describe('a budget plan shops a route-priced pick by what its route buys', () => {
    test('route inputs are separate purchases, summed across picks; ordinary picks stay one of each', async () => {
        const { default: combatSimUI } = await import('./combat-sim-ui.js');
        const shard = { itemHrid: '/items/shard', count: 20, name: 'Shard' };
        const base = { itemHrid: '/items/plain_spear', enhancementLevel: 13, count: 1, name: 'Plain Spear +13' };
        const buys = {
            a: { itemHrid: '/items/refined_spear', enhancementLevel: 13, routeMaterials: [shard, base] },
            b: { itemHrid: '/items/refined_bow', enhancementLevel: 13, routeMaterials: [shard] },
            c: { itemHrid: '/items/ring', enhancementLevel: 2, name: 'Ring +2' },
            d: { itemHrid: '/items/ring', enhancementLevel: 2, name: 'Ring +2' },
        };
        const spy = vi.spyOn(combatSimUI, 'upgradeRowPurchase').mockImplementation((pick) => buys[pick.key]);
        try {
            const items = planPurchases(['a', 'b', 'c', 'd'].map((key) => ({ key })));
            expect(
                items.map(({ itemHrid, enhancementLevel, count }) => ({ itemHrid, enhancementLevel, count }))
            ).toEqual([
                { itemHrid: '/items/shard', enhancementLevel: 0, count: 40 },
                { itemHrid: '/items/plain_spear', enhancementLevel: 13, count: 1 },
                { itemHrid: '/items/ring', enhancementLevel: 2, count: 1 },
            ]);
            // The route's own target item is never on the list
            expect(items.some((item) => item.itemHrid === '/items/refined_spear')).toBe(false);
        } finally {
            spy.mockRestore();
        }
    });

    test('a base the route crafts is not shopped for twice when the plan is opened again', async () => {
        const { default: combatSimUI } = await import('./combat-sim-ui.js');
        const dm = (await import('../../core/data-manager.js')).default;
        const made = (hrid, inputItems, upgradeItemHrid = '') => ({
            type: '/action_types/cheesesmithing',
            inputItems,
            upgradeItemHrid,
            outputItems: [{ itemHrid: hrid, count: 1 }],
        });
        const actions = {
            '/actions/refine': made('/items/refined_spear', [{ itemHrid: '/items/shard', count: 20 }], '/items/spear'),
            '/actions/spear': made('/items/spear', [{ itemHrid: '/items/ingot', count: 10 }]),
            '/actions/ingot': made('/items/ingot', [{ itemHrid: '/items/ore', count: 2 }]),
        };
        const before = { items: game.itemDetailMap, inventory: game.inventory };
        dm.getActionDetails = (hrid) => actions[hrid] || null;
        // What an enhancing run reads of the character
        const reads = {
            getCommunityBuffLevel: () => 0,
            getAchievementBuffRatioBoost: () => 0,
            getAchievementBuffFlatBoost: () => 0,
            getPersonalBuffFlatBoost: () => 0,
            getHouseRoomLevel: () => 0,
            getHouseRooms: () => new Map(),
            getActionDrinkSlots: () => [],
        };
        Object.assign(dm, reads);
        game.itemDetailMap = Object.fromEntries(
            ['shard', 'spear', 'ingot', 'ore'].map((name) => [`/items/${name}`, { name, isTradable: true }])
        );
        const purchase = ({ kept, ...baseCrafts }) => ({
            itemHrid: '/items/refined_spear',
            enhancementLevel: 7,
            routeMaterials: [
                { itemHrid: '/items/shard', count: 20, name: 'shard' },
                { itemHrid: '/items/ingot', count: 10, name: 'ingot' },
            ],
            routeCraft: {
                actionHrid: '/actions/refine',
                upgradeItemLevel: 0,
                upgradeBaseAcquisition: {
                    kind: 'craft',
                    itemHrid: '/items/spear',
                    startLevel: 0,
                    targetLevel: 0,
                    baseCrafts,
                    ...kept,
                },
            },
        });
        const made1 = { '/items/spear': '/actions/spear' };
        const spy = vi.spyOn(combatSimUI, 'upgradeRowPurchase').mockImplementation((pick) => purchase(pick));
        const list = (...picks) => Object.fromEntries(planPurchases(picks).map((item) => [item.itemHrid, item.count]));
        try {
            game.inventory = [];
            expect(list(made1)).toEqual({ '/items/shard': 20, '/items/ingot': 10 });
            game.inventory = [{ itemHrid: '/items/spear', count: 1, itemLocationHrid: '/item_locations/inventory' }];
            expect(list(made1)).toEqual({ '/items/shard': 20 });
            // Two picks, one held copy: of the base itself, then of something both bases are made from
            expect(list(made1, made1)).toEqual({ '/items/shard': 40, '/items/ingot': 10 });
            const made2 = { ...made1, '/items/ingot': '/actions/ingot' };
            game.inventory = [{ itemHrid: '/items/ingot', count: 10, itemLocationHrid: '/item_locations/inventory' }];
            expect(list(made2, made2)).toEqual({ '/items/shard': 40, '/items/ore': 20 });
            // The same with a base that keeps its level, held at that level: each pick takes one copy
            const enhancementMaterials = [{ itemHrid: '/items/ore', count: 5 }];
            const made3 = { ...made1, kept: { kind: 'fresh-enhance', targetLevel: 7, enhancementMaterials } };
            const spear = {
                itemHrid: '/items/spear',
                enhancementLevel: 7,
                itemLocationHrid: '/item_locations/inventory',
            };
            game.inventory = [{ ...spear, count: 1 }];
            expect(list(made3)).toEqual({ '/items/shard': 20 });
            expect(list(made3, made3)).toEqual({ '/items/shard': 40, '/items/ingot': 10, '/items/ore': 5 });
            game.inventory = [{ ...spear, count: 2 }];
            expect(list(made3, made3)).toEqual({ '/items/shard': 40 });
        } finally {
            spy.mockRestore();
            for (const read of Object.keys(reads)) delete dm[read];
            delete dm.getActionDetails;
            game.itemDetailMap = before.items;
            game.inventory = before.inventory;
        }
    });

    test.each([
        ['bought at its level', 'buy', [{ itemHrid: '/items/spear', enhancementLevel: 7, count: 1, name: 'spear +7' }]],
        ['already held', 'owned', []],
    ])('a pick that crafts a material keeps its base %s, and never lists coins', async (_label, kind, base) => {
        const { default: combatSimUI } = await import('./combat-sim-ui.js');
        const dm = (await import('../../core/data-manager.js')).default;
        const actions = {
            '/actions/refine': {
                type: '/action_types/cheesesmithing',
                inputItems: [
                    { itemHrid: '/items/ingot', count: 10 },
                    { itemHrid: '/items/coin', count: 5_000_000 },
                ],
                upgradeItemHrid: '/items/spear',
                retainAllEnhancement: true,
                outputItems: [{ itemHrid: '/items/refined_spear', count: 1 }],
            },
            '/actions/ingot': {
                type: '/action_types/cheesesmithing',
                inputItems: [{ itemHrid: '/items/ore', count: 2 }],
                outputItems: [{ itemHrid: '/items/ingot', count: 1 }],
            },
        };
        const before = { items: game.itemDetailMap, inventory: game.inventory };
        dm.getActionDetails = (hrid) => actions[hrid] || null;
        game.itemDetailMap = Object.fromEntries(
            ['coin', 'spear', 'ingot', 'ore'].map((name) => [`/items/${name}`, { name, isTradable: true }])
        );
        game.inventory = [
            { itemHrid: '/items/spear', enhancementLevel: 7, count: 1, itemLocationHrid: '/item_locations/inventory' },
        ];
        const spy = vi.spyOn(combatSimUI, 'upgradeRowPurchase').mockImplementation(() => ({
            itemHrid: '/items/refined_spear',
            enhancementLevel: 7,
            routeMaterials: [{ itemHrid: '/items/ore', count: 20, name: 'ore' }, ...base],
            routeCraft: {
                actionHrid: '/actions/refine',
                upgradeItemLevel: 7,
                upgradeBaseAcquisition: {
                    kind,
                    itemHrid: '/items/spear',
                    startLevel: 7,
                    targetLevel: 7,
                    inputCrafts: { '/items/ingot': '/actions/ingot' },
                },
            },
        }));
        try {
            expect(planPurchases([{}]).map(({ routeKey: _key, ...item }) => item)).toEqual(
                expect.arrayContaining([expect.objectContaining({ itemHrid: '/items/ore', count: 20 }), ...base])
            );
            expect(planPurchases([{}])).toHaveLength(1 + base.length);
        } finally {
            spy.mockRestore();
            delete dm.getActionDetails;
            game.itemDetailMap = before.items;
            game.inventory = before.inventory;
        }
    });

    test('a refine-priced pick buys its refinement materials, not the ★ item, a refined cape included', async () => {
        const { default: combatSimUI } = await import('./combat-sim-ui.js');
        const shard = { itemHrid: '/items/shard', count: 20, name: 'Shard' };
        const mirror = { itemHrid: '/items/mirror', count: 2, name: 'Mirror' };
        const buys = {
            a: { itemHrid: '/items/refined_spear', enhancementLevel: 10, refineMaterials: [shard] },
            // The same refine named by a second pick (another loadout) is still one refine
            b: { itemHrid: '/items/refined_spear', enhancementLevel: 10, refineMaterials: [shard] },
            // A different refine sharing the shard needs its own count
            c: { itemHrid: '/items/refined_bow', enhancementLevel: 10, refineMaterials: [shard, mirror] },
            // A refined cape is self-enhanced and refine-priced: its shards still go on the list
            d: {
                itemHrid: '/items/sinister_cape_refined',
                enhancementLevel: 7,
                selfEnhance: { fromLevel: 7, toLevel: 7, isSelf: false },
                refineMaterials: [{ itemHrid: '/items/cape_shard', count: 5, name: 'Cape Shard' }],
            },
            // A plain cape enhanced at the bench stays off the list
            e: {
                itemHrid: '/items/cape',
                enhancementLevel: 9,
                selfEnhance: { fromLevel: 7, toLevel: 9, isSelf: true },
            },
            f: { itemHrid: '/items/ring', enhancementLevel: 2, name: 'Ring +2' },
        };
        const spy = vi.spyOn(combatSimUI, 'upgradeRowPurchase').mockImplementation((pick) => buys[pick.key]);
        try {
            const items = planPurchases(['a', 'b', 'c', 'd', 'e', 'f'].map((key) => ({ key })));
            expect(
                items.map(({ itemHrid, enhancementLevel, count }) => ({ itemHrid, enhancementLevel, count }))
            ).toEqual([
                { itemHrid: '/items/shard', enhancementLevel: 0, count: 40 },
                { itemHrid: '/items/mirror', enhancementLevel: 0, count: 2 },
                { itemHrid: '/items/cape_shard', enhancementLevel: 0, count: 5 },
                { itemHrid: '/items/ring', enhancementLevel: 2, count: 1 },
            ]);
        } finally {
            spy.mockRestore();
        }
    });

    test('an ability pick asks for its whole book stack, the larger one when two picks share a book', async () => {
        const { default: combatSimUI } = await import('./combat-sim-ui.js');
        const buys = {
            a: { itemHrid: '/items/life_drain', enhancementLevel: 0, quantity: 430, name: 'Life Drain' },
            b: { itemHrid: '/items/entangle', enhancementLevel: 0, quantity: 37, name: 'Entangle' },
            c: { itemHrid: '/items/life_drain', enhancementLevel: 0, quantity: 600, name: 'Life Drain' },
            d: { itemHrid: '/items/entangle', enhancementLevel: 0, quantity: 12, name: 'Entangle' },
        };
        const spy = vi.spyOn(combatSimUI, 'upgradeRowPurchase').mockImplementation((pick) => buys[pick.key]);
        try {
            const items = planPurchases(['a', 'b', 'c', 'd'].map((key) => ({ key })));
            expect(items.map(({ itemHrid, count }) => ({ itemHrid, count }))).toEqual([
                { itemHrid: '/items/life_drain', count: 600 },
                { itemHrid: '/items/entangle', count: 37 },
            ]);
        } finally {
            spy.mockRestore();
        }
    });

    test('the compact breakdown names the route that priced a row even with the setting off', () => {
        const html = ui._renderCostBreakdown({
            buys: [],
            credits: [],
            net: 170,
            sharedRoute: { applied: true, route: 'mirror', real: 170, advisorNet: 200, preference: 'mirror' },
        });
        expect(html).toContain("Priced by Mirror, your preferred route: 170, 30 below the advisor's own quote.");
    });

    test('a held copy a route uses up reads as used, not bought', () => {
        const html = ui._renderCostBreakdown({
            buys: [
                { hrid: '/items/spear', name: 'Spear', enhancementLevel: 13, price: 50, source: 'mirror' },
                { hrid: '/items/spear', name: 'Spear', enhancementLevel: 12, price: 20, forgone: true },
            ],
            credits: [],
            gross: 70,
            credit: 0,
            net: 70,
            source: 'mirror',
            sharedRoute: { applied: true, route: 'mirror', real: 70, advisorNet: 90, preference: 'auto' },
        });
        expect(html).toContain('Build with mirrors ');
        expect(html).toContain('Use your ');
        expect(html).toContain('gives up 20 of sale');
        expect(html).not.toContain('could not be drawn');
    });

    test('a route-priced Craft row says it is crafted, not bought', () => {
        const html = ui._renderCostBreakdown({
            buys: [{ hrid: '/items/spear', name: 'Spear', enhancementLevel: 13, price: 170, source: 'craft' }],
            credits: [],
            gross: 170,
            credit: 0,
            net: 170,
            source: 'craft',
            sharedRoute: { applied: true, route: 'craft', real: 170, advisorNet: 180, preference: 'auto' },
        });
        expect(html).toContain('Craft ');
        expect(html).not.toContain('Buy ');
    });
});

describe('the Lab Sim panel reads what it remembers in one batch', () => {
    beforeEach(() => {
        ui.destroy();
        storage.written = {};
        storage.values = {};
        storage.pending = {};
        storage.unreadable = false;
        game.characterId = 'me';
    });

    afterEach(() => {
        ui.destroy();
        vi.restoreAllMocks();
        storage.values = {};
        storage.unreadable = false;
    });

    test('stored values come back, absent ones keep their defaults, no single read is made for them', async () => {
        storage.values = {
            labSimTokenBuffLevels_me: { labyrinthCombatDamageLevel: 7 },
            labSimUpgradeTargetFloor_me: 12,
            // Another character's record is never served to this one
            labSimUpgradeTargetFloor_alt: 99,
        };
        const storageModule = (await import('../../core/storage.js')).default;
        const many = vi.spyOn(storageModule, 'getMany');
        const tryMany = vi.spyOn(storageModule, 'tryGetMany');
        const single = vi.spyOn(storageModule, 'get');
        const singleTry = vi.spyOn(storageModule, 'tryGet');

        ui.buildPanel();
        await settle();

        // One batch of the panel's own (the comparison store reads its runs in another)
        const panelBatches = many.mock.calls.filter(([keys]) => keys.includes('labSimTokenBuffLevels_me'));
        expect(panelBatches).toHaveLength(1);
        expect(tryMany).toHaveBeenCalledTimes(1);
        expect(tryMany.mock.calls[0][0]).toEqual(
            expect.arrayContaining(['labSimUpgradeTargetFloor_me', 'labSimUpgradeTargetFloor'])
        );
        expect(tryMany.mock.calls[0][0]).not.toContain('labSimUpgradeTargetFloor_alt');
        const asked = new Set([...panelBatches[0][0], ...tryMany.mock.calls[0][0]]);
        expect(single.mock.calls.map((call) => call[0]).filter((key) => asked.has(key))).toEqual([]);
        expect(singleTry.mock.calls.map((call) => call[0]).filter((key) => asked.has(key))).toEqual([]);
        expect(ui._tokenBuffOverrides).toEqual({ labyrinthCombatDamageLevel: 7 });
    });

    test('a checked batch that could not be read is re-read one key at a time, not taken for absent', async () => {
        storage.values = { labSimTokenBuffLevels_me: { labyrinthCombatDamageLevel: 7 } };
        storage.unreadable = true;
        const storageModule = (await import('../../core/storage.js')).default;
        const singleTry = vi.spyOn(storageModule, 'tryGet');

        ui.buildPanel();
        await settle();

        // The plain batch still answers; the all-or-nothing one fell back to the per-key reads that say
        // exactly which could not be made (every one, here)
        expect(ui._tokenBuffOverrides).toEqual({ labyrinthCombatDamageLevel: 7 });
        expect(singleTry.mock.calls.map((call) => call[0])).toContain('labSimUpgradeTargetFloor_me');
    });
});

describe('the Run tab on the real panel', () => {
    beforeEach(() => {
        game.characterId = 'me';
    });

    afterEach(() => {
        ui.destroy();
        game.characterId = 'me';
    });

    const content = () => ui.panel.querySelector('#mwi-labsim-forecast-content');

    test('its tab button shows the form, and another tab hides it', () => {
        ui.buildPanel();
        ui.show();
        ui.panel.querySelector('#mwi-labsim-tab-forecast').click();

        expect(content().style.display).toBe('flex');
        expect(content().querySelector('#mwi-labsim-forecast-go')).not.toBeNull();
        expect(ui._isLabBusy()).toBe(false);

        ui.panel.querySelector('#mwi-labsim-tab-configure').click();
        expect(content().style.display).toBe('none');
    });

    test('keeps what it drew over a close and reopen, and drops it for another character', () => {
        ui.buildPanel();
        ui.showForecast();
        const results = () => content().querySelector('#mwi-labsim-forecast-results');
        results().textContent = 'Floors 3-4';

        ui.hide();
        ui.show();
        expect(results().textContent).toBe('Floors 3-4');

        ui.hide();
        game.characterId = 'alt';
        ui.show();
        expect(results().textContent).toBe('');
    });

    test('another Lab run pressed during a forecast does not start, and says why', async () => {
        ui.buildPanel();
        ui.showForecast();
        vi.spyOn(ui._forecast, 'isBusy').mockReturnValue(true);
        const status = () => ui.panel.querySelector('#mwi-labsim-status').textContent;
        const started = () => [ui.isRunning, ui._runStarting, ui._upgradeRunning, ui._skillingRunning];
        for (const id of ['run', 'upgrade-run', 'trigger-run', 'skilling-upgrade']) {
            const button = ui.panel.querySelector(`#mwi-labsim-${id}`);
            expect(button, id).not.toBeNull();
            const token = ui._runStartToken;
            ui._setStatus('');
            button.click();
            await Promise.resolve();
            expect(started(), id).toEqual([false, false, false, false]);
            expect(ui._runStartToken, id).toBe(token);
        }
        await ui._onSimulate();
        expect(status()).toContain('The run forecast is going');
    });

    test('pays a redraw owed to the forecast when it ends', () => {
        ui.buildPanel();
        ui.showForecast();
        const flush = vi.spyOn(ui, '_flushViewRedraw');
        ui._forecast._setRunning(true);
        ui._forecast._setRunning(false);
        expect(flush).toHaveBeenCalled();
    });

    test('is destroyed with the panel and built again with the next one', () => {
        ui.buildPanel();
        ui.showForecast();
        ui.destroy();
        expect(ui._forecast).toBeNull();

        ui.buildPanel();
        ui.showForecast();
        expect(content().querySelector('#mwi-labsim-forecast-go')).not.toBeNull();
    });
});
