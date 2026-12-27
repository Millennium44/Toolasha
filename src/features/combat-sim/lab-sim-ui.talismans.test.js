/** @vitest-environment happy-dom
 *
 * Talisman rows in the Lab Simulator's Upgrade tab, through the real Analyze button, the real analysis and the real
 * line ranking and orb solver. Only the simulation is stood in for: a win rate read off the build it was handed, by the
 * engine's own talisman rules, so a row that was not applied shows no gain. The mocks are
 * lab-sim-ui.stop-putback.test.js's, with a character, loadouts and prices each test sets.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../utils/enhancement-input-pricing.js', () => {
    const unpriced = { price: null, unpriced: true, estimated: false };
    return {
        priceMirror: () => unpriced,
        priceBase: () => unpriced,
        getCheapestProtectionPrice: () => ({ price: null, itemHrid: null }),
        perAttemptMaterialCost: () => ({ cost: 0, hasCost: false, hasMissingPrices: true }),
    };
});
import {
    CURRENT_BELT_ITEMS,
    MODIFIER_DETAILS,
    TALISMAN_ENHANCEMENT_TABLE,
} from '../../__fixtures__/talisman-bonuses.js';
import { ORB_ITEMS, TALISMAN_INFO, talismanRow } from '../../__fixtures__/talisman-reroll.js';
import { computeTalismanBonuses } from '../../utils/talisman-bonuses.js';

const game = vi.hoisted(() => ({
    monsters: [],
    skipLevels: {},
    players: [],
    abilityDetailMap: {},
    editedDTOs: null,
    characterId: 'me',
    remember: false,
    loadoutAbilities: [],
}));
const sim = vi.hoisted(() => ({ cancelled: 0, calls: [], armorWins: true, winRate: null, before: null }));
/** loadouts: id → build; snapshots: id → saved loadout; loadoutOf: monster → id; prices: `hrid:level` → ask */
const char = vi.hoisted(() => ({
    talismans: [],
    slotted: [],
    loadouts: {},
    snapshots: {},
    loadoutOf: {},
    init: {},
    prices: {},
}));
const storage = vi.hoisted(() => ({ written: {}, values: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 100,
        getSetting: (key) => key === 'combatSim_rememberUpgradeResults' && game.remember,
        getSettingValue: (_key, fallback) => fallback,
        setSetting: () => {},
        setSettingValue: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (key in storage.values ? storage.values[key] : fallback),
        tryGet: async (key) =>
            key in storage.values ? { found: true, value: storage.values[key] } : { found: false, value: null },
        getMany: async function (keys, store) {
            return new Map(await Promise.all(keys.map(async (key) => [key, await this.get(key, store, null)])));
        },
        tryGetMany: async function (keys, store) {
            const reads = await Promise.all(keys.map((key) => this.tryGet(key, store)));
            return new Map(keys.map((key, i) => [key, reads[i]]));
        },
        set: async (key, value) => {
            storage.written[key] = value;
        },
        delete: async (key) => {
            delete storage.written[key];
            return true;
        },
        update: async (key, mutate) => {
            const current = key in storage.written ? storage.written[key] : storage.values[key];
            const value = mutate(current, key in storage.written || key in storage.values);
            if (value === undefined) return { written: false, value: current };
            storage.written[key] = value;
            return { written: true, value };
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => char.init,
        getItemDetails: (hrid) => char.init.itemDetailMap?.[hrid] ?? null,
        getCharacterTalismans: () => char.talismans,
        getSlottedTalismans: () => char.slotted,
        getEquipment: () => new Map(),
        getSkills: () => [],
        getInventory: () => [],
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        characterItems: [],
        characterEquipment: new Map(),
        get characterData() {
            return { characterAbilities: [], characterInfo: null, labyrinth: null, characterSetting: null };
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
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: async () => {},
    saveGeometry: async () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
    markPanelInteracted: () => {},
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => ({
        ...char.init,
        talismansEnabled: Boolean(char.init.talismanModifierDetailMap),
        actionDetailMap: { '/actions/combat/fly': {} },
        houseRoomDetailMap: {},
        abilityDetailMap: game.abilityDetailMap,
    }),
    buildAllPlayerDTOs: async () => ({ players: game.players, selfHrid: game.players[0]?.hrid }),
    getCombatZones: () => [],
    getCommunityBuffs: () => ({}),
    getLabyrinthMonsters: () => game.monsters,
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    parseShykaiImport: () => null,
    buildShykaiExportPlayer: () => ({}),
    recomputeLevelGapDebuffs: () => {},
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => {
    const original = await importOriginal();
    const ask = (hrid, level = 0) => char.prices[`${hrid}:${level}`] ?? null;
    return {
        ...original,
        getItemPriceInfo: (hrid, options = {}) => {
            const price = ask(hrid, options.enhancementLevel || 0);
            return price ? { price, source: 'book', estimated: false } : null;
        },
    };
});
const csv = vi.hoisted(() => ({ saved: [] }));
vi.mock('../../utils/csv-export.js', async (importOriginal) => ({
    ...(await importOriginal()),
    downloadCsv: (_name, content) => {
        csv.saved.push(content);
        return true;
    },
}));
vi.mock('./combat-sim-runner.js', () => ({
    runLabyrinthSimulation: async (params) => {
        sim.calls.push(params);
        await sim.before?.(sim.calls.length);
        const rate = sim.winRate(params.playerDTOs[0], params.monsterHrid);
        return { labyAttemptCount: 1000, encounters: Math.round(rate * 1000), deaths: {}, simulatedTime: 1e9 };
    },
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
            upgradeRowPurchase: original.upgradeRowPurchase,
            upgradeRowActionsHtml: () => '',
            wireUpgradeRowActions: () => {},
        },
    };
});
vi.mock('../combat/labyrinth-clear-rate.js', () => ({
    SKIP_THRESHOLD_RANGE: 60,
    default: {
        getCombatExperienceBonus: () => 0,
        combatRoomXpMultiplier: () => 1,
        getLabyrinthCombatBuffs: () => [],
        getCombatSkipRoomLevel: (hrid) => game.skipLevels[hrid] || 0,
        getRecommendedCombatRoomLevel: () => 0,
        getLabyrinthLoadoutId: (hrid) => char.loadoutOf[hrid] ?? 0,
        buildLabyrinthPlayerDTO: (id) => structuredClone(char.loadouts[id] ?? char.loadouts[0]),
        getPlayerEffectiveCombatLevel: () => 100,
        estimateCombatXpPerHour: () => 0,
        getTargetRoomLevel: () => 0,
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        get: () => null,
        get snapshots() {
            return char.snapshots;
        },
        getAllSnapshots: () => Object.values(char.snapshots),
    },
}));

const { default: ui, planPurchases } = await import('./lab-sim-ui.js');

async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 5));
}

const BELT = '/equipment_types/belt';
const MEDIUM = '/items/dragon_belt';
const ARMOR = '/talisman_modifiers/armor';
const MELEE = '/talisman_modifiers/melee_damage';
const A2 = [{ hrid: ARMOR, grade: 2 }];
const A6 = [{ hrid: ARMOR, grade: 6 }];
const M1 = [{ hrid: MELEE, grade: 1 }];
const RAT = '/monsters/rat';
const BAT = '/monsters/bat';

const owned = (id, modifiers, slotIndex = 0) => ({
    ...talismanRow(id, modifiers),
    talismanTypeHrid: '/talisman_types/combat',
    pendingModifiers: null,
    lockedModifierHrid: '',
    slotIndex,
});
/** A build wearing `worn` ({slot: lines}) on `belt`, or no belt at all */
const build = (worn = {}, belt = MEDIUM, extra = {}) => ({
    hrid: 'p1',
    equipment: belt ? { [BELT]: { hrid: belt, enhancementLevel: 0 } } : {},
    abilities: [],
    houseRooms: {},
    guildShrineLevels: {},
    ...(Object.keys(worn).length
        ? { talismans: Object.entries(worn).map(([slot, modifiers]) => ({ slotIndex: Number(slot), modifiers })) }
        : {}),
    ...extra,
});
/** The Armor the engine's own talisman rules read off a build */
const armorOf = (dto) => {
    const belt = dto.equipment?.[BELT];
    if (!belt) return 0;
    return (
        computeTalismanBonuses({
            talismans: dto.talismans,
            belt: { itemHrid: belt.hrid, enhancementLevel: belt.enhancementLevel },
            itemDetailMap: CURRENT_BELT_ITEMS,
            modifierDetailMap: MODIFIER_DETAILS,
            enhancementTable: TALISMAN_ENHANCEMENT_TABLE,
        }).combat.armor || 0
    );
};
const sigOf = (dto) =>
    (dto.talismans || [])
        .map((t) => `${t.slotIndex}:${t.modifiers.map((m) => `${m.hrid.split('/').pop()}${m.grade}`).join('+')}`)
        .join(' ');

describe('talismans in the Lab Upgrade tab, pressed through Analyze', () => {
    const results = () => ui.panel.querySelector('#mwi-labsim-upgrade-results');
    const text = () => results().textContent.replace(/\s+/g, ' ');
    const status = () => ui.panel.querySelector('#mwi-labsim-status').textContent;
    const box = () => ui.panel.querySelector('[data-lab-upgrade-dimension="talisman"]');
    const chip = () => ui.panel.querySelector('[data-lab-mode-chip="talisman"]');
    const last = () => spied.at(-1);
    let spied;

    const open = async (scope = 'all') => {
        ui.buildPanel();
        await settle();
        ui._switchTab('upgrade');
        ui.panel.querySelector('#mwi-labsim-monster').value = RAT;
        ui.panel.querySelector('#mwi-labsim-level').value = '170';
        ui.panel.querySelector('#mwi-labsim-level-source').value = 'configure';
        const select = ui.panel.querySelector('#mwi-labsim-upgrade-scope');
        select.value = scope;
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
        for (const el of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            el.checked = el === box();
            el.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
        const drawn = [];
        spied = drawn;
        for (const name of ['_renderAllFightsResults', '_renderUpgradeResults']) {
            const real = Object.getPrototypeOf(ui)[name];
            ui[name] = function (result, ...rest) {
                drawn.push(result);
                return real.call(this, result, ...rest);
            };
        }
    };
    const analyze = async () => {
        ui.panel.querySelector('#mwi-labsim-upgrade-run').click();
        for (let i = 0; i < 2000 && ui._upgradeRunning; i++) await settle();
        expect(ui._upgradeRunning).toBe(false);
    };
    const rows = (type) => (last()?.results || []).filter((r) => !type || r.candidate.type === type);
    const reached = (row) => row.fights.filter((f) => f.applied).map((f) => f.monsterHrid);
    /** The builds simulated for a fight, after `from` calls */
    const simmed = (monster) => sim.calls.filter((c) => c.monsterHrid === monster).map((c) => c.playerDTOs[0]);

    beforeEach(() => {
        Object.assign(sim, { cancelled: 0, calls: [], before: null });
        sim.winRate = (dto) => Math.min(0.95, 0.3 + armorOf(dto) * 0.01);
        game.monsters = [
            { hrid: RAT, name: 'Rat' },
            { hrid: BAT, name: 'Bat' },
        ];
        game.skipLevels = { [RAT]: 130, [BAT]: 150 };
        game.remember = false;
        game.players = [{ hrid: 'p1', equipment: {}, abilities: [] }];
        game.editedDTOs = { p1: build({ 1: A2 }) };
        for (const key of Object.keys(storage.written)) delete storage.written[key];
        for (const key of Object.keys(storage.values)) delete storage.values[key];
        Object.assign(char, {
            talismans: [owned(1, A2, 1), owned(2, A6)],
            slotted: [owned(1, A2, 1)],
            loadouts: { 0: build({ 1: A2 }) },
            snapshots: {},
            loadoutOf: {},
            prices: {},
            init: {
                abilityDetailMap: {},
                itemDetailMap: { ...CURRENT_BELT_ITEMS, ...ORB_ITEMS },
                talismanInfo: TALISMAN_INFO,
                talismanModifierDetailMap: MODIFIER_DETAILS,
                enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
            },
        });
    });
    afterEach(() => {
        ui.destroy();
        delete ui._renderAllFightsResults;
        delete ui._renderUpgradeResults;
    });

    test('the tick is off by default, and hidden and off while the game data has no talismans', async () => {
        ui.buildPanel();
        await settle();
        expect(box().checked).toBe(false);
        expect(chip().style.display).toBe('inline-flex');
        ui.destroy();
        char.init = { abilityDetailMap: {}, itemDetailMap: {} };
        ui.buildPanel();
        await settle();
        expect(chip().style.display).toBe('none');
        expect(box().disabled).toBe(true);
    });

    test('a spare is one row over every fight, free, with the empty socket a row of its own', async () => {
        await open();
        await analyze();
        const swaps = rows('talisman_swap');
        // The worn G2 and the belt's second, empty socket
        expect(swaps.map((r) => r.candidate.replacesSig === '').sort()).toEqual([false, true]);
        for (const row of swaps) {
            expect(row.cost).toBe(0);
            expect(reached(row)).toEqual([RAT, BAT]);
            expect(row.attemptsDelta).toBeLessThan(0);
            expect(row.costDetail.source).toBe('talisman');
        }
        const filled = simmed(RAT).map(sigOf);
        expect(filled).toContain('1:armor6');
        expect(filled).toContain('1:armor2 2:armor6');
        expect(text()).toContain('Fill an empty slot');
        expect(results().querySelector('[data-talisman-tag]')).not.toBeNull();
        expect(text()).not.toContain('Buys nothing');
    });

    test('rerolls come from ranking the lines on the fights; with no orb price the cost is unknown, never 0', async () => {
        await open();
        await analyze();
        const rerolls = rows('talisman_reroll');
        expect(rerolls.length).toBeGreaterThan(0);
        expect(rerolls.length).toBeLessThanOrEqual(3);
        for (const row of rerolls) {
            expect(row.cost).toBeNull();
            expect(row.attemptsSavedPerMillion).toBeNull();
            expect(row.costDetail.net).toBeNull();
        }
        // The best line for a fight won by Armor is Armor
        expect(rerolls[0].candidate.talismanLines.some((m) => m.hrid === ARMOR)).toBe(true);
        // No budget buys a row whose price is unknown
        ui.panel.querySelector('#mwi-labsim-budget-input').value = '900b';
        ui.panel.querySelector('#mwi-labsim-budget-plan').click();
        expect(ui.panel.querySelector('#mwi-labsim-budget').textContent).not.toContain('Reroll');
    });

    test('priced orbs: a reroll row costs coins and joins the plan, which buys no item for it', async () => {
        for (const hrid of Object.keys(ORB_ITEMS)) char.prices[`${hrid}:0`] = 1000;
        // One reroll grade is a gain well past the noise
        sim.winRate = (dto) => Math.min(0.95, 0.1 + armorOf(dto) * 0.05);
        char.talismans = [owned(1, A2, 1)];
        await open();
        await analyze();
        const rerolls = rows('talisman_reroll');
        expect(rerolls.length).toBeGreaterThan(0);
        for (const row of rerolls) {
            expect(row.cost).toBeGreaterThan(0);
            expect(row.attemptsSavedPerMillion).toBeGreaterThan(0);
        }
        ui.panel.querySelector('#mwi-labsim-budget-input').value = '900b';
        ui.panel.querySelector('#mwi-labsim-budget-plan').click();
        const plan = ui.panel.querySelector('#mwi-labsim-budget').textContent;
        // One talisman, so one of its targets
        expect((plan.match(/Reroll /g) || []).length).toBe(1);
        expect(planPurchases(rerolls)).toEqual([]);
    });

    test('Verify puts the rows on each loadout again', async () => {
        char.talismans = [owned(1, A2, 1), owned(2, M1, 2), owned(3, A6), owned(4, A6)];
        char.slotted = char.talismans.slice(0, 2);
        char.loadouts = { 0: build({ 1: A2, 2: M1 }), 8: build({ 1: M1, 2: A2 }) };
        char.snapshots = { 8: { name: 'Eight', talismanIdMap: { 1: 2, 2: 1 } } };
        char.loadoutOf = { [BAT]: 8 };
        await open();
        await analyze();
        const swaps = rows('talisman_swap');
        expect(swaps.map((r) => reached(r).length)).toEqual([2, 2]);

        sim.calls = [];
        ui.panel.querySelector('[data-af-verify-top]').click();
        for (let i = 0; i < 400 && (ui._verify?.running || !sim.calls.length); i++) await settle();
        await settle();
        expect(simmed(RAT).map(sigOf)).toContain('1:armor6 2:melee_damage1');
        expect(simmed(BAT).map(sigOf)).toContain('1:melee_damage1 2:armor6');
        expect(status()).not.toMatch(/failed/i);
    });

    test('the joint check measures two talisman picks at once', async () => {
        for (const hrid of Object.keys(ORB_ITEMS)) char.prices[`${hrid}:0`] = 1000;
        // One reroll grade is a gain well past the noise
        sim.winRate = (dto) => Math.min(0.95, 0.1 + armorOf(dto) * 0.05);
        char.talismans = [owned(1, A2, 1), owned(2, M1, 2), owned(3, A6)];
        char.slotted = char.talismans.slice(0, 2);
        char.loadouts = { 0: build({ 1: A2, 2: M1 }) };
        await open();
        await analyze();
        ui.panel.querySelector('#mwi-labsim-budget-input').value = '900b';
        ui.panel.querySelector('#mwi-labsim-budget-plan').click();
        sim.calls = [];
        ui.panel.querySelector('#mwi-labsim-verify-combo').click();
        for (let i = 0; i < 400 && !sim.calls.length; i++) await settle();
        for (let i = 0; i < 20; i++) await settle();
        // A swap in one slot and a reroll in the other, on the same build
        const together = simmed(RAT).filter((dto) =>
            dto.talismans.every((t) => ![A2, M1].some((was) => JSON.stringify(was) === JSON.stringify(t.modifiers)))
        );
        expect(together.length).toBeGreaterThan(0);
        expect(ui.panel.querySelector('#mwi-labsim-combo-result').textContent.length).toBeGreaterThan(0);
    });

    test('a budget of 0 takes the free swap, once, though the spare fits two places', async () => {
        await open();
        await analyze();
        ui.panel.querySelector('#mwi-labsim-budget-input').value = '0';
        ui.panel.querySelector('#mwi-labsim-budget-plan').click();
        const plan = ui.panel.querySelector('#mwi-labsim-budget').textContent;
        expect((plan.match(/armor/gi) || []).length).toBeGreaterThan(0);
        expect((plan.match(/Swap |Fill an empty/g) || []).length).toBe(1);
    });

    test('a free swap inside the noise has no value figure and no plan takes it', async () => {
        // One more win in a thousand
        sim.winRate = (dto) => 0.5 + (armorOf(dto) > 5 ? 0.001 : 0);
        await open();
        await analyze();
        for (const row of rows('talisman_swap')) {
            expect(row.significant).toBe(false);
            expect(row.attemptsSavedPerMillion).toBeNull();
        }
        ui.panel.querySelector('#mwi-labsim-budget-input').value = '0';
        ui.panel.querySelector('#mwi-labsim-budget-plan').click();
        expect(ui.panel.querySelector('#mwi-labsim-budget').textContent).not.toMatch(/Swap |Fill an empty/);
    });

    test('two loadouts share a belt: a row about the shared talisman reaches both, one about the other only its fight', async () => {
        // The same A2, in slot 1 of one and slot 2 of the other; only the second wears the Melee one
        char.talismans = [owned(1, A2, 1), owned(2, A6), owned(3, M1)];
        char.snapshots = {
            7: { name: 'Seven', talismanIdMap: { 1: 1, 2: 0 } },
            8: { name: 'Eight', talismanIdMap: { 1: 3, 2: 1 } },
        };
        char.loadouts = { 0: build({ 1: A2 }), 7: build({ 1: A2 }), 8: build({ 1: M1, 2: A2 }) };
        char.loadoutOf = { [RAT]: 7, [BAT]: 8 };
        await open();
        await analyze();
        const swap = (sig, lines) =>
            rows('talisman_swap').find(
                (r) => r.candidate.replacesSig.includes(sig) && r.candidate.talismanLines[0].grade === lines[0].grade
            );
        expect(reached(swap('armor', A6))).toEqual([RAT, BAT]);
        expect(reached(swap('melee', A6))).toEqual([BAT]);
        expect(simmed(BAT).map(sigOf)).toContain('1:melee_damage1 2:armor6');
        // One row per reroll, not one per loadout
        const names = rows('talisman_reroll').map((r) => r.candidate.description);
        expect(new Set(names).size).toBe(names.length);
        expect(rows('talisman_reroll').some((r) => reached(r).length === 2)).toBe(true);
    });

    test('duplicates: a second copy of a worn talisman is offered, a copy that is already worn twice is not', async () => {
        char.talismans = [owned(1, A6, 1), owned(2, A6), owned(3, A6)];
        char.slotted = [owned(1, A6, 1)];
        char.loadouts = { 0: build({ 1: A6 }) };
        await open();
        await analyze();
        // Into the empty socket only: swapping a talisman for its twin changes nothing
        expect(rows('talisman_swap').map((r) => r.candidate.replacesSig)).toEqual(['']);
        ui.destroy();
        char.talismans = [owned(1, A6, 1), owned(2, A6, 2)];
        char.slotted = char.talismans;
        char.loadouts = { 0: build({ 1: A6, 2: A6 }) };
        await open();
        await analyze();
        expect(rows('talisman_swap')).toEqual([]);
    });

    describe('no belt', () => {
        beforeEach(() => {
            char.slotted = [];
            char.talismans = [owned(1, A6), owned(2, A6), owned(3, A2)];
            char.loadouts = { 0: build({}, null) };
        });

        test('a belt is tried with the talismans held; without a price its cost is unknown, never 0', async () => {
            await open();
            await analyze();
            const belts = rows('talisman_belt');
            expect(belts.length).toBeGreaterThan(0);
            for (const row of belts) {
                expect(row.cost).toBeNull();
                expect(row.attemptsDelta).toBeLessThan(0);
                expect(reached(row)).toEqual([RAT, BAT]);
            }
            expect(simmed(RAT)[0].equipment[BELT]).toBeUndefined();
            expect(rows('talisman_reroll')).toEqual([]);
            expect(text()).toMatch(/Talisman Belt/);
        });

        test('with a price, it is the cost', async () => {
            for (const hrid of Object.keys(CURRENT_BELT_ITEMS)) char.prices[`${hrid}:0`] = 5_000_000;
            await open();
            await analyze();
            const held = rows('talisman_belt').filter((r) => !r.candidate.newTalismans);
            expect(held.length).toBeGreaterThan(0);
            for (const row of held) expect(row.cost).toBe(5_000_000);
        });

        test('nothing held: rows for new talismans, and an unpriced core leaves them unpriced', async () => {
            char.talismans = [];
            for (const hrid of Object.keys(CURRENT_BELT_ITEMS)) char.prices[`${hrid}:0`] = 5_000_000;
            await open();
            await analyze();
            const fresh = rows('talisman_belt');
            expect(fresh.length).toBeGreaterThan(0);
            for (const row of fresh) {
                expect(row.candidate.newTalismans).toBeTruthy();
                expect(row.cost).toBeNull();
            }
        });

        test('a loadout with an empty belt slot is fought in the worn belt, not beltless', async () => {
            char.talismans = [owned(1, A2, 1), owned(2, A6)];
            char.slotted = [owned(1, A2, 1)];
            char.snapshots = { 7: { name: 'Seven' }, 8: { name: 'Eight', talismanIdMap: { 1: 0, 2: 0 } } };
            char.loadouts = { 0: build({ 1: A2 }), 7: build({}, null), 8: build({}, null) };
            char.loadoutOf = { [RAT]: 7, [BAT]: 8 };
            await open();
            await analyze();
            expect(rows('talisman_belt')).toEqual([]);
            // Every simulation wears the belt, the ranking's talisman-less baseline included
            expect(simmed(RAT).every((dto) => dto.equipment[BELT].hrid === MEDIUM)).toBe(true);
            expect(simmed(RAT).map(sigOf)).toContain('1:armor2');
            expect(simmed(BAT)[0].equipment[BELT].hrid).toBe(MEDIUM);
            // Every slot blank takes them all out
            const base = last().baseline.fights;
            expect(base[0].winRate).toBeGreaterThan(base[1].winRate);
        });
    });

    test('nothing to try says so in the empty table and the status line', async () => {
        char.talismans = [];
        char.slotted = [];
        char.loadouts = { 0: build({}) };
        await open();
        await analyze();
        expect(rows()).toEqual([]);
        expect(results().querySelector('[data-upgrade-talisman-note]').textContent).toMatch(/^Talismans: /);
        expect(text()).not.toContain('check that combat skip levels');
        expect(status()).toContain('Talismans: ');
    });

    test('fights never won rank nothing, and the swaps still show', async () => {
        sim.winRate = () => 0;
        await open();
        await analyze();
        expect(rows('talisman_reroll')).toEqual([]);
        expect(rows('talisman_swap').length).toBe(2);
        expect(last().talismanNote).toMatch(/reroll|ranked/i);
    });

    test('a remembered table comes back with its talisman rows and note', async () => {
        game.remember = true;
        char.talismans = [owned(1, A2, 1)];
        sim.winRate = () => 0.5;
        char.loadouts = { 0: build({}, null) };
        char.slotted = [];
        await open();
        await analyze();
        expect(rows('talisman_belt').length).toBeGreaterThan(0);
        const note = results().querySelector('[data-upgrade-talisman-note]').textContent;
        await settle();
        ui.destroy();
        Object.assign(storage.values, JSON.parse(JSON.stringify(storage.written)));
        const ran = sim.calls.length;
        ui.buildPanel();
        ui._switchTab('upgrade');
        await settle();
        // The panel's own read of the remembered table, as opening it does
        await ui._restoreUpgradeResults();
        expect(sim.calls.length).toBe(ran);
        expect(results().querySelector('[data-upgrade-talisman-note]')?.textContent).toBe(note);
        expect(results().querySelector('[data-talisman-tag]')).not.toBeNull();
    });

    test('the export names the kind, and leaves an unknown cost empty', async () => {
        csv.saved.length = 0;
        await open();
        await analyze();
        const button = ui.panel.querySelector('button[data-csv-export]');
        button.click();
        expect(csv.saved[0]).toContain('talisman swap');
        const reroll = csv.saved[0].split('\n').find((line) => line.includes('talisman reroll'));
        expect(reroll).toContain(',,');
    });

    test.each([
        ['while the lines are ranked', 5],
        ['while the rows are simulated', null],
    ])('Stop %s: the run ends, and no later simulation starts', async (_when, at) => {
        await open();
        if (at === null) {
            await analyze();
            // Among the rows: the ranking and both baselines are behind it
            at = sim.calls.length - 5;
            sim.calls = [];
        }
        const stopAt = at;
        sim.before = async (n) => {
            if (n === stopAt) ui.panel.querySelector('#mwi-labsim-upgrade-stop').click();
        };
        await analyze();
        const started = sim.calls.length;
        await settle();
        expect(sim.calls.length).toBe(started);
        expect(rows('talisman_swap').length + rows('talisman_reroll').length).toBeLessThan(5);
        expect(status()).toMatch(/cancel|stopped/i);
    });

    test('a run stopped while ranking puts the table before it back', async () => {
        await open();
        await analyze();
        const before = results().innerHTML;
        sim.calls = [];
        sim.before = async (n) => {
            if (n === 4) ui.panel.querySelector('#mwi-labsim-upgrade-stop').click();
        };
        await analyze();
        expect(results().innerHTML).toBe(before);
    });

    describe('the Configure fight', () => {
        test('rows name the slot, and a free swap that clears the noise pays for itself', async () => {
            await open('single');
            await analyze();
            const swaps = rows('talisman_swap');
            expect(swaps.map((r) => r.candidate.talismanSlot).sort()).toEqual([1, 2]);
            expect(swaps.every((r) => r.significant && r.cost === 0 && r.winRateDelta > 0)).toBe(true);
            expect(rows('talisman_reroll').every((r) => r.cost === null)).toBe(true);
            expect(text()).toContain('Slot 1');
        });

        test('a free swap inside the noise shows no Gold/1%', async () => {
            sim.winRate = (dto) => 0.5 + (armorOf(dto) > 5 ? 0.001 : 0);
            await open('single');
            await analyze();
            expect(rows('talisman_swap').every((r) => r.significant === false)).toBe(true);
            expect(text()).not.toContain('pays for itself');
        });

        test("another player's build gets no rows and a note saying whose talismans these are", async () => {
            game.editedDTOs = { p1: build({ 1: A2 }, MEDIUM, { hrid: 'someone' }) };
            await open('single');
            await analyze();
            expect(rows()).toEqual([]);
            expect(results().querySelector('[data-upgrade-talisman-note]')).not.toBeNull();
            // The baseline alone: nothing was ranked
            expect(sim.calls.length).toBeLessThan(5);
        });
    });
});
