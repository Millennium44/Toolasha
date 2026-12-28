/** @vitest-environment happy-dom
 *
 * Talisman rows of the Lab's Upgrade tab over builds made the real way: loadouts as the server sends them
 * (`characterLoadoutMap`, `talismanIdMap` with string slots and 0 for blank), through the real loadout store, the real
 * `buildLabyrinthPlayerDTO` and the real Configure editor. Belts have one, two or three slots here, so a loadout's own
 * belt can be smaller than the worn one. Only the simulation is stood in for.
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

/** What the character is, in the shapes `init_character_data` and `initClientData` send */
const live = vi.hoisted(() => ({ init: {}, character: {}, worn: new Map(), talismans: [] }));
vi.mock('../../core/data-manager.js', () => {
    const known = {
        getInitClientData: () => live.init,
        getItemDetails: (hrid) => live.init.itemDetailMap?.[hrid] ?? null,
        getCharacterTalismans: () => live.talismans,
        getSlottedTalismans: () => live.talismans.filter((t) => t.slotIndex >= 1),
        getEquipment: () => live.worn,
        get characterEquipment() {
            return live.worn;
        },
        get characterData() {
            return live.character;
        },
        getSkills: () =>
            ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'].map((name) => ({
                skillHrid: `/skills/${name}`,
                level: 100,
            })),
        getInventory: () => [],
        getCurrentCharacterId: () => 1,
        getCurrentCharacterName: () => 'Tester',
        getCurrentCharacterGameMode: () => 'standard',
        characterItems: [],
        getCommunityBuffLevel: () => 0,
        getAchievementBuffs: () => [],
        getMooPassBuffs: () => [],
        getEquippedAbilities: () => [],
        getPartyMembers: () => ({ members: [], source: null }),
        on: () => {},
        off: () => {},
    };
    return { default: new Proxy(known, { get: (t, key) => (key in t ? t[key] : () => null) }) };
});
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
const sim = vi.hoisted(() => ({ cancelled: 0, workers: 2, calls: [], armorWins: true, winRate: null, before: null }));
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
        setJSON: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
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
    isSimulationInFlight: () => false,
    cancelActiveSimulations: () => {
        sim.cancelled++;
    },
    cancelSimulation: () => {
        sim.cancelled++;
    },
    getMaxWorkers: () => sim.workers,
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

const { default: ui } = await import('./lab-sim-ui.js');
const { default: store } = await import('../combat/loadout-snapshot.js');
const { applyCandidateToDTO } = await import('./upgrade-advisor.js');
const { default: clearRate } = await import('../combat/labyrinth-clear-rate.js');

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const BELT = '/equipment_types/belt';
const ONE = '/items/talisman_belt';
const TWO = '/items/dragon_belt';
const THREE = '/items/orions_belt';
const ARMOR = '/talisman_modifiers/armor';
const RAT = '/monsters/rat';
const BAT = '/monsters/bat';
const armor = (grade) => [{ hrid: ARMOR, grade }];
const owned = (id, grade, slotIndex = 0) => ({
    ...talismanRow(id, armor(grade)),
    talismanTypeHrid: '/talisman_types/combat',
    pendingModifiers: null,
    lockedModifierHrid: '',
    slotIndex,
});
/** A loadout as the server sends it; `belt` null leaves the slot blank */
const loadout = (name, belt, talismanIdMap) => ({
    name,
    characterID: 1,
    actionTypeHrid: '/action_types/combat',
    wearableMap: { '/item_locations/belt': belt ? `1::/item_locations/inventory::${belt}::0` : '' },
    abilityMap: { 1: '', 2: '', 3: '', 4: '', 5: '' },
    foodItemHrids: ['', '', ''],
    drinkItemHrids: ['', '', ''],
    ...(talismanIdMap ? { talismanIdMap } : {}),
});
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
const slotsOf = (dto) =>
    Object.fromEntries((dto.talismans || []).map((t) => [t.slotIndex, t.modifiers.map((m) => m.grade).join()]));

describe('Lab talisman rows over real loadout builds', () => {
    let drawn;
    const status = () => ui.panel.querySelector('#mwi-labsim-status').textContent;
    const results = () => ui.panel.querySelector('#mwi-labsim-upgrade-results');
    const rows = (type) => (drawn.at(-1)?.results || []).filter((r) => !type || r.candidate.type === type);
    const simmed = (monster) => sim.calls.filter((c) => c.monsterHrid === monster).map((c) => c.playerDTOs[0]);
    const setBox = (id, value) => {
        const el = ui.panel.querySelector(id);
        el.value = value;
        el.dispatchEvent(new window.Event('change', { bubbles: true }));
    };
    const open = async (scope) => {
        ui.buildPanel();
        await ui._editor.initEditor();
        await settle();
        ui._switchTab('upgrade');
        setBox('#mwi-labsim-upgrade-scope', scope);
        for (const el of ui.panel.querySelectorAll('[data-lab-upgrade-dimension]')) {
            el.checked = el.getAttribute('data-lab-upgrade-dimension') === 'talisman';
            el.dispatchEvent(new window.Event('change', { bubbles: true }));
        }
    };
    const analyze = async () => {
        ui.panel.querySelector('#mwi-labsim-upgrade-run').click();
        for (let i = 0; i < 2000 && ui._upgradeRunning; i++) await settle();
        expect(ui._upgradeRunning).toBe(false);
    };
    const saveLoadouts = (map, assigned) => {
        live.character = {
            characterInfo: {},
            characterLoadoutMap: map,
            characterAbilities: [],
            characterSetting: {
                labyrinthLoadoutRat: assigned[0],
                labyrinthLoadoutBat: assigned[1],
                labyrinthSkipThresholdRat: 10,
                labyrinthSkipThresholdBat: 10,
            },
        };
        store._onLoadoutsUpdated({ characterLoadoutMap: map });
        store._markReady();
    };
    const wear = (belt) => {
        live.worn = new Map(
            belt
                ? [
                      [
                          '/item_locations/belt',
                          { itemHrid: belt, enhancementLevel: 0, itemLocationHrid: '/item_locations/belt' },
                      ],
                  ]
                : []
        );
    };

    beforeEach(() => {
        drawn = [];
        Object.assign(sim, { cancelled: 0, workers: 2, calls: [], before: null });
        sim.winRate = (dto) => Math.min(0.95, 0.3 + armorOf(dto) * 0.01);
        live.init = {
            abilityDetailMap: {},
            actionDetailMap: { '/actions/combat/fly': { type: '/action_types/combat' } },
            houseRoomDetailMap: {},
            combatMonsterDetailMap: {
                [RAT]: { hrid: RAT, name: 'Rat', isLabyrinthMonster: true },
                [BAT]: { hrid: BAT, name: 'Bat', isLabyrinthMonster: true },
            },
            itemDetailMap: { ...CURRENT_BELT_ITEMS, ...ORB_ITEMS },
            talismanInfo: TALISMAN_INFO,
            talismanModifierDetailMap: MODIFIER_DETAILS,
            enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
        };
        const seen = drawn;
        for (const name of ['_renderAllFightsResults', '_renderUpgradeResults']) {
            const real = Object.getPrototypeOf(ui)[name];
            ui[name] = function (result, ...rest) {
                seen.push(result);
                return real.call(this, result, ...rest);
            };
        }
        vi.spyOn(clearRate, 'getCombatSkipRoomLevel').mockReturnValue(130);
        vi.spyOn(clearRate, 'combatRoomXpMultiplier').mockReturnValue(1);
    });
    afterEach(() => {
        ui.destroy();
        delete ui._renderAllFightsResults;
        delete ui._renderUpgradeResults;
        vi.restoreAllMocks();
    });

    test('a loadout with a smaller belt of its own: talismans past its slots do nothing, and every row still runs', async () => {
        wear(THREE);
        live.talismans = [owned(1, 2, 1), owned(2, 6, 3), owned(3, 1)];
        // No talisman map: the slotted ones stay on, as many as one slot takes
        saveLoadouts({ 7: loadout('Small', ONE), 8: loadout('Big', THREE, { 1: 0, 2: 1, 3: 0 }) }, [7, 8]);
        await open('all');
        await analyze();
        expect(status()).not.toMatch(/failed|Left out/);
        expect(rows('talisman_swap').length).toBeGreaterThan(0);
        for (const dto of simmed(RAT)) {
            expect(dto.equipment[BELT].hrid).toBe(ONE);
        }
        // The slot-3 talisman is a spare to the one-slot loadout, so its swap runs there
        expect(simmed(RAT).map(slotsOf)).toContainEqual({ 1: '6', 3: '6' });
        expect(
            rows().some((r) => r.candidate.type === 'talisman_reroll' && r.candidate.replacesSig.includes('@6'))
        ).toBe(false);
        // The map moved talisman 1 to slot 2 and named nothing else, so slot 3 keeps its own
        expect(simmed(BAT).map(slotsOf)).toContainEqual({ 2: '2', 3: '6' });
    });

    test('a row that cannot be put on a loadout is left out and said; the rest of the table stands', async () => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6)];
        saveLoadouts({ 7: loadout('Seven', TWO, { 1: 1, 2: 0, 3: 0 }) }, [7, 7]);
        const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const scope of ['all', 'single']) {
            await open(scope);
            if (scope === 'single') setBox('#mwi-labsim-monster', RAT);
            sim.calls = [];
            // Swaps lose their lines between being made and being applied
            const build = ui._talismanRows;
            ui._talismanRows = function (...args) {
                const made = build.apply(this, args);
                const prepare = made.prepare;
                made.prepare = async (run) => {
                    const prepared = await prepare(run);
                    const broken = prepared.candidates.find((c) => c.type === 'talisman_swap');
                    broken.talismanLines = [];
                    return prepared;
                };
                return made;
            };
            await analyze();
            delete ui._talismanRows;
            expect(rows('talisman_swap')).toHaveLength(1);
            expect(rows('talisman_reroll').length).toBeGreaterThan(0);
            expect(status()).toContain('Left out, could not be put on a loadout: ');
            if (scope === 'all') expect(drawn.at(-1).budget.sims).toBe(sim.calls.length);
            ui.destroy();
        }
        expect(quiet).toHaveBeenCalled();
    });

    test('the Configure fight and All fights build one loadout alike: worn belt in a blank slot, no belt rows', async () => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6)];
        saveLoadouts({ 7: loadout('Blank', null, { 1: 0, 2: 1, 3: 0 }) }, [7, 7]);
        await open('single');
        setBox('#mwi-labsim-monster', RAT);
        await analyze();
        expect(rows('talisman_belt')).toEqual([]);
        expect(rows('talisman_swap').length).toBe(2);
        const configured = simmed(RAT);
        expect(configured.every((dto) => dto.equipment[BELT]?.hrid === TWO)).toBe(true);
        expect(configured.map(slotsOf)).toContainEqual({ 2: '2' });
        const edited = ui._editor.getEditedDTOs()[ui._editor.getSelfHrid()];
        const [fight] = ui._collectLabyrinthFights();
        expect([edited.equipment, edited.talismans]).toEqual([fight.dto.equipment, fight.dto.talismans]);
    });

    test.each([
        ['all', 'one build', TWO, [['Seven', TWO, { 1: 1, 2: 0, 3: 0 }]]],
        [
            'all',
            'two belts',
            THREE,
            [
                ['Small', ONE],
                ['Big', THREE, { 1: 0, 2: 1, 3: 0 }],
            ],
        ],
        [
            'all',
            'no belt',
            null,
            [
                ['Bare', null, { 1: 0, 2: 0, 3: 0 }],
                ['Two', TWO, { 1: 1, 2: 2, 3: 0 }],
            ],
        ],
        ['single', 'one build', TWO, [['Seven', TWO, { 1: 1, 2: 0, 3: 0 }]]],
        ['single', 'no belt', null, [['Bare', null, { 1: 0, 2: 0, 3: 0 }]]],
    ])('one bar, one count (%s, %s): it only moves on, and ends on what ran', async (scope, _name, belt, saved) => {
        wear(belt);
        live.talismans = [owned(1, 2, belt ? 1 : 0), owned(2, 6)];
        const map = Object.fromEntries(saved.map((args, i) => [7 + i, loadout(...args)]));
        saveLoadouts(map, [7, 6 + saved.length]);
        await open(scope);
        if (scope === 'single') setBox('#mwi-labsim-monster', RAT);
        sim.calls = [];
        const text = ui.panel.querySelector('#mwi-labsim-upgrade-progress-text');
        const seen = [];
        sim.before = async () => {
            const [, current, total] = text.textContent.match(/^(\d+) \/ (\d+)/) || [];
            if (total) seen.push([Number(current), Number(total)]);
        };
        await analyze();
        // Find Max, before a Configure run, tries other room levels under a step count of its own
        const ran = sim.calls.filter((c) => c.roomLevel === 130).length;
        expect(seen.length).toBeGreaterThan(ran / 2);
        seen.forEach(([current, total], i) => {
            expect(current).toBeLessThanOrEqual(total);
            if (i) {
                expect(current).toBeGreaterThanOrEqual(seen[i - 1][0]);
                expect(current / total).toBeGreaterThanOrEqual(seen[i - 1][0] / seen[i - 1][1]);
            }
        });
        expect(text.textContent).toMatch(new RegExp(`^${ran} / ${ran}\\b`));
        // While the lines are ranked the count, and the time left read off it, already holds the rows that follow
        expect(seen[0][1]).toBeGreaterThanOrEqual(ran);
        if (scope === 'all') expect(status()).toContain(`${ran} simulations`);
    });

    test('a fight’s outcome in the opened details may wrap on a phone, and only there', async () => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6)];
        saveLoadouts({ 7: loadout('Seven', TWO, { 1: 1, 2: 0, 3: 0 }) }, [7, 7]);
        await open('all');
        await analyze();
        const fight = results().querySelector('[data-fight-changed]');
        expect(fight.className).toBe('mwi-lab-fight');
        expect(fight.lastElementChild.style.whiteSpace).toBe('nowrap');
        const css = [...document.querySelectorAll('style')].map((el) => el.textContent).join('');
        const [desktop, phone] = css.split('@media (max-width: 768px) {\n        .mwi-lab-fight');
        expect(desktop).not.toContain('.mwi-lab-fight');
        // Every outcome under its own fight, so none reads as the next fight's
        expect(phone).toMatch(/^ \{ flex-direction: column;/);
        expect(phone).toContain('white-space: normal !important');
    });

    test('a row for a belt with more slots counts the loadout’s talisman the smaller belt has no slot for', () => {
        wear(ONE);
        live.talismans = [owned(1, 2), owned(2, 6)];
        saveLoadouts({ 7: loadout('Small', ONE, { 1: 1, 2: 2, 3: 0 }) }, [7, 7]);
        const dto = clearRate.buildLabyrinthPlayerDTO(7);
        const belt = (upgradeHrid) =>
            applyCandidateToDTO(dto, { type: 'equipment', slot: BELT, upgradeHrid, upgradeLevel: 0 }, live.init);
        const lone = { ...belt(TWO), talismans: dto.talismans.filter((t) => t.slotIndex === 1) };
        expect(armorOf(belt(TWO))).toBeGreaterThan(armorOf(lone) * 2);
        // And the belt it wears counts the first alone
        expect(armorOf(dto)).toBe(armorOf({ ...dto, talismans: lone.talismans }));
    });

    test.each([
        ['all', 'one build, two fights', [7, 7]],
        ['all', 'two builds, a fight each', [7, 8]],
        ['single', 'one fight', [7, 7]],
    ])('the time left while lines are ranked covers the rows that follow (%s: %s)', async (scope, _name, assigned) => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6), owned(3, 4)];
        saveLoadouts(
            { 7: loadout('Seven', TWO, { 1: 1, 2: 0, 3: 0 }), 8: loadout('Eight', TWO, { 1: 3, 2: 0, 3: 0 }) },
            assigned
        );
        await open(scope);
        const text = ui.panel.querySelector('#mwi-labsim-upgrade-progress-text');
        vi.useFakeTimers();
        try {
            sim.workers = 6;
            const shown = [];
            sim.before = () => {
                const [, minutes = 0, seconds = 0] = text.textContent.match(/~(?:(\d+)m ?)?(?:(\d+)s)? left/) || [];
                const left = Number(minutes) * 60 + Number(seconds);
                if (left && /Talisman line/.test(text.textContent)) shown.push([Date.now(), left]);
                return new Promise((resolve) => setTimeout(resolve, 3000));
            };
            ui.panel.querySelector('#mwi-labsim-upgrade-run').click();
            for (let i = 0; i < 2000 && ui._upgradeRunning; i++) await vi.advanceTimersByTimeAsync(500);
            expect(ui._upgradeRunning).toBe(false);
            const end = Date.now();
            expect(shown.length).toBeGreaterThan(3);
            for (const [at, left] of shown) expect(left).toBeGreaterThanOrEqual(((end - at) / 1000) * 0.8);
        } finally {
            vi.useRealTimers();
        }
    });

    const wearAll = (belt, necklaceLevel) => {
        wear(belt);
        const neck = '/item_locations/neck';
        live.worn.set(neck, { itemHrid: '/items/neck', enhancementLevel: necklaceLevel, itemLocationHrid: neck });
        live.init.itemDetailMap = {
            ...live.init.itemDetailMap,
            '/items/neck': { equipmentDetail: { type: '/equipment_types/neck', combatStats: { armor: 1 } } },
        };
    };
    const kitOf = ({ equipment, talismans, abilities, food, drinks }) =>
        structuredClone({
            equipment: Object.fromEntries(Object.entries(equipment).filter(([, item]) => item)),
            slots: slotsOf({ talismans }),
            abilities,
            food,
            drinks,
        });

    test('one loadout with blank slots is one build in the tiles, in Configure and in All fights', async () => {
        wearAll(TWO, 7);
        live.talismans = [owned(1, 2, 1), owned(2, 3, 2), owned(3, 6), owned(4, 5, 3)];
        saveLoadouts({ 7: loadout('Blank', null, { 1: 3, 2: 0, 3: 0 }) }, [7, 7]);
        await open('all');
        const tile = kitOf(clearRate.buildLabyrinthPlayerDTO(7));
        expect(tile.equipment[BELT]).toEqual({ hrid: TWO, enhancementLevel: 0 });
        expect(tile.equipment['/equipment_types/neck']).toEqual({ hrid: '/items/neck', enhancementLevel: 7 });
        // Slot 3 is past the belt: it stays in the build, for a belt with room, and the fight does not count it
        expect(tile.slots).toEqual({ 1: '6', 2: '3', 3: '5' });

        const editor = ui._editor;
        setBox('#mwi-labsim-monster', BAT);
        expect(kitOf(editor._editedDTOs[editor._activeEditPlayer])).toEqual(tile);
        expect(kitOf(editor._loadoutBaselineDTOs[editor._activeEditPlayer])).toEqual(tile);
        await analyze();
        // The ranking simulates changed belts first; the baseline is this build
        expect(simmed(RAT).map(kitOf)).toContainEqual(tile);
        expect(simmed(BAT).map(kitOf)).toContainEqual(tile);
    });

    test('another player’s tab in Configure takes nothing from this character’s worn gear', async () => {
        wearAll(TWO, 7);
        live.talismans = [owned(1, 2, 1), owned(2, 3, 2), owned(3, 6)];
        saveLoadouts({ 7: loadout('Blank', null, { 1: 3, 2: 0, 3: 0 }) }, [7, 7]);
        await open('all');
        const editor = ui._editor;
        const other = structuredClone(editor._editedDTOs[editor._activeEditPlayer]);
        Object.assign(other, { hrid: 'player2', equipment: {}, talismans: [] });
        editor._editedDTOs.player2 = other;
        editor._originalDTOs.player2 = structuredClone(other);
        const self = structuredClone(editor._editedDTOs[editor._selfHrid]);
        editor._activeEditPlayer = 'player2';
        setBox('#mwi-labsim-monster', BAT);
        for (const dto of [editor._editedDTOs.player2, editor._loadoutBaselineDTOs.player2]) {
            expect(kitOf(dto).equipment).toEqual({});
            // Only what the loadout names, never the slotted ones
            expect(Object.values(slotsOf(dto)).filter((grade) => grade !== '6')).toEqual([]);
        }
        expect(editor._editedDTOs[editor._selfHrid]).toEqual(self);
    });

    test('Stop in the Current scope: the status does not call the run complete', async () => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6), owned(3, 4)];
        saveLoadouts({ 7: loadout('Seven', TWO, { 1: 1, 2: 0, 3: 0 }) }, [7, 7]);
        await open('single');
        const text = ui.panel.querySelector('#mwi-labsim-upgrade-progress-text');
        let inRows = 0;
        sim.before = async () => {
            if (/ → |swap/i.test(text.textContent) && ++inRows === 2) {
                ui.panel.querySelector('#mwi-labsim-upgrade-stop').click();
            }
        };
        await analyze();
        expect(rows().length).toBeGreaterThan(0);
        expect(status()).toContain(`Upgrade analysis stopped: ${rows().length} upgrade`);
        expect(status()).not.toMatch(/complete/i);
    });

    test('Stop between simulations: the status says stopped, and counts what ran', async () => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6), owned(3, 4)];
        saveLoadouts({ 7: loadout('Seven', TWO, { 1: 1, 2: 0, 3: 0 }) }, [7, 7]);
        await open('all');
        const text = ui.panel.querySelector('#mwi-labsim-upgrade-progress-text');
        let inRows = 0;
        sim.before = async () => {
            // In the rows, with some of them already measured
            if (/ → |swap/i.test(text.textContent) && ++inRows === 4) {
                ui.panel.querySelector('#mwi-labsim-upgrade-stop').click();
            }
        };
        await analyze();
        expect(rows().length).toBeGreaterThan(0);
        const ran = sim.calls.length;
        expect(status()).toContain('All-fights analysis stopped: ');
        expect(status()).toContain(`, ${ran} simulations run before Stop`);
        expect(status()).not.toContain('complete');
    });

    test('every talisman slot blank under a blank belt slot: the worn belt, with nothing in it', async () => {
        wear(TWO);
        live.talismans = [owned(1, 2, 1), owned(2, 6)];
        saveLoadouts({ 7: loadout('No map', null), 8: loadout('All out', null, { 1: 0, 2: 0, 3: 0 }) }, [7, 8]);
        await open('all');
        await analyze();
        expect(rows('talisman_belt')).toEqual([]);
        expect([...simmed(RAT), ...simmed(BAT)].every((dto) => dto.equipment[BELT].hrid === TWO)).toBe(true);
        expect(simmed(RAT).map(slotsOf)).toContainEqual({ 1: '2' });
        expect(slotsOf(simmed(BAT)[0])).toEqual({});
        const winRate = (hrid) => drawn.at(-1).baseline.fights.find((f) => f.monsterHrid === hrid).winRate;
        expect(winRate(RAT)).toBeGreaterThan(winRate(BAT));
    });

    test('changing another tick before the talisman data loads keeps Talismans in the saved selection', async () => {
        wear(null);
        live.talismans = [];
        saveLoadouts({}, [0, 0]);
        await open('all');
        await settle();
        const key = Object.keys(storage.written).find(
            (k) => Array.isArray(storage.written[k]) && storage.written[k].includes('talisman')
        );
        expect(key).toBeTruthy();
        Object.assign(storage.values, JSON.parse(JSON.stringify(storage.written)));
        ui.destroy();
        const { talismanModifierDetailMap: _later, ...before } = live.init;
        live.init = before;
        ui.buildPanel();
        for (let i = 0; i < 10; i++) await settle();
        const house = ui.panel.querySelector('[data-lab-upgrade-dimension="house"]');
        house.checked = true;
        house.dispatchEvent(new window.Event('change', { bubbles: true }));
        await settle();
        expect(storage.written[key]).toContain('house');
        expect(storage.written[key]).toContain('talisman');
        expect(results()).not.toBeNull();
    });
});
