/** @vitest-environment happy-dom
 *
 * A labyrinth room's loadout keeps the worn piece in every slot it leaves blank, and a clear rate measured with that
 * piece is never shown for another. Loadouts as the server sends them, through the real loadout store, the real
 * `buildLabyrinthPlayerDTO` and the real sim cache; only the simulation is stood in for.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const live = vi.hoisted(() => ({ init: {}, character: {}, worn: new Map(), talismans: [], on: {} }));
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
            ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic', 'milking'].map((name) => ({
                skillHrid: `/skills/${name}`,
                level: 100,
            })),
        getInventory: () => [],
        getCurrentCharacterId: () => 1,
        characterItems: [],
        getCommunityBuffLevel: () => 0,
        getCharacterGuildBuffLevel: () => 0,
        getAchievementBuffs: () => [],
        getMooPassBuffs: () => [],
        getEquippedAbilities: () => [],
        on: (event, handler) => {
            (live.on[event] ||= []).push(handler);
        },
        off: () => {},
    };
    return { default: new Proxy(known, { get: (t, key) => (key in t ? t[key] : () => null) }) };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'loadoutSnapshot' || key === 'labyrinthClearRate',
        getSettingValue: (_key, fallback) => fallback,
        setSetting: () => {},
        setSettingValue: () => {},
        onSettingChange: () => () => {},
    },
}));
const stored = vi.hoisted(() => ({ map: new Map() }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => stored.map.get(key) ?? fallback,
        tryGet: async (key) => ({ found: stored.map.has(key), value: stored.map.get(key) ?? null }),
        set: async (key, value) => {
            stored.map.set(key, structuredClone(value));
            return true;
        },
        getJSON: async (_key, _store, fallback = null) => fallback,
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
const sim = vi.hoisted(() => ({ dtos: [], during: null }));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    runLabyrinthSimulation: async ({ playerDTOs }) => {
        sim.dtos.push(structuredClone(playerDTOs[0]));
        sim.during?.();
        return { labyAttemptCount: 100, encounters: 80, deaths: {}, simulatedTime: 1e12 };
    },
    runBlindBuffProbe: vi.fn(),
    runPlayerStatProbe: vi.fn(),
    cancelSimulation: () => {},
    getMaxWorkers: () => 1,
}));

const { CURRENT_BELT_ITEMS, MODIFIER_DETAILS, TALISMAN_ENHANCEMENT_TABLE } =
    await import('../../__fixtures__/talisman-bonuses.js');
const { default: store } = await import('./loadout-snapshot.js');
const { simBuild } = await import('../../utils/script-version.js');
const { default: lab } = await import('./labyrinth-clear-rate.js');

const RAT = '/monsters/rat';
const BAT = '/monsters/bat';
const TWO_SLOTS = '/items/dragon_belt';
const piece = (type, combat = { armor: 5 }, noncombat = {}) => ({
    equipmentDetail: { type: `/equipment_types/${type}`, combatStats: combat, noncombatStats: noncombat },
});
const ITEMS = {
    ...CURRENT_BELT_ITEMS,
    '/items/helmet': piece('head'),
    '/items/robe': piece('body'),
    '/items/sword': piece('main_hand'),
    '/items/bow': piece('two_hand'),
    '/items/shield': piece('off_hand'),
    '/items/necklace': piece('neck', { criticalRate: 0.02 }),
    '/items/ring': piece('ring', { armor: 1 }),
    // Gear a fight never reads
    '/items/brush': piece('milking_tool', {}, { milkingSpeed: 0.2 }),
    '/items/collectors_boots': piece('feet', { criticalRate: 0 }, { gatheringQuantity: 0.1 }),
};
const slotOf = (hrid) => `/item_locations/${ITEMS[hrid].equipmentDetail.type.split('/').pop()}`;
const wear = (gear) => {
    live.worn = new Map(
        Object.entries(gear).map(([name, enhancementLevel]) => {
            const itemHrid = `/items/${name}`;
            return [slotOf(itemHrid), { itemHrid, enhancementLevel, itemLocationHrid: slotOf(itemHrid) }];
        })
    );
};
/** A loadout as the server sends it: slots it leaves blank are empty strings */
const loadout = (name, gear, talismanIdMap) => ({
    name,
    characterID: 1,
    actionTypeHrid: '/action_types/combat',
    useExactEnhancement: true,
    wearableMap: {
        '/item_locations/neck': '',
        ...Object.fromEntries(
            Object.entries(gear).map(([item, level]) => [
                slotOf(`/items/${item}`),
                `1::/item_locations/inventory::/items/${item}::${level}`,
            ])
        ),
    },
    abilityMap: { 1: '', 2: '', 3: '', 4: '', 5: '' },
    foodItemHrids: ['', '', ''],
    drinkItemHrids: ['', '', ''],
    ...(talismanIdMap ? { talismanIdMap } : {}),
});
const save = (map, assigned = {}) => {
    live.character = {
        characterInfo: {},
        characterLoadoutMap: map,
        characterAbilities: [],
        characterItems: [],
        characterSetting: { labyrinthLoadoutRat: 7, labyrinthLoadoutBat: 8, ...assigned },
    };
    store._onLoadoutsUpdated({ characterLoadoutMap: map });
    store._markReady();
};
const talisman = (id, grade, slotIndex = 0) => ({
    id,
    slotIndex,
    talismanTypeHrid: '/talisman_types/combat',
    modifiers: [{ hrid: '/talisman_modifiers/armor', grade }],
});
const gearOf = (dto) =>
    Object.fromEntries(
        Object.entries(dto.equipment)
            .filter(([, item]) => item)
            .map(([type, item]) => [type.split('/').pop(), `${item.hrid.split('/').pop()}+${item.enhancementLevel}`])
    );
const gradesOf = (dto) => Object.fromEntries((dto.talismans || []).map((t) => [t.slotIndex, t.modifiers[0].grade]));
const FULL = { helmet: 5, robe: 5, sword: 10, shield: 3, necklace: 4, ring: 1, dragon_belt: 0 };

beforeEach(() => {
    live.init = {
        versionTimestamp: 'v1',
        abilityDetailMap: {},
        actionDetailMap: { '/actions/combat/fly': { type: '/action_types/combat' } },
        houseRoomDetailMap: {},
        combatMonsterDetailMap: {
            [RAT]: { hrid: RAT, name: 'Rat', isLabyrinthMonster: true },
            [BAT]: { hrid: BAT, name: 'Bat', isLabyrinthMonster: true },
        },
        itemDetailMap: ITEMS,
        talismanModifierDetailMap: MODIFIER_DETAILS,
        enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
    };
    Object.assign(sim, { dtos: [], during: null });
    live.talismans = [];
    stored.map.clear();
    lab.combatCache.clear();
    lab._combatCacheMeta.clear();
    lab.recommendations.clear();
    lab._keptGearBaseline = lab._snapshotFingerprint = lab._settingsFingerprint = null;
    lab._combatCacheLoaded = false;
});
afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('the build a labyrinth fight is simulated in', () => {
    test('a blank slot keeps the worn piece at its worn level', () => {
        wear({ necklace: 7, helmet: 2 });
        save({ 7: loadout('Blank neck', { helmet: 5, sword: 10 }) });
        expect(gearOf(lab.buildLabyrinthPlayerDTO(7))).toEqual({
            head: 'helmet+5',
            main_hand: 'sword+10',
            neck: 'necklace+7',
        });
    });

    test('a worn two-hander stays unless the loadout names a hand; its off-hand puts the bow away', () => {
        wear({ bow: 9, robe: 1 });
        save({ 7: loadout('No hands', { helmet: 5 }), 8: loadout('Off-hand', { shield: 3 }) });
        expect(gearOf(lab.buildLabyrinthPlayerDTO(7))).toEqual({ head: 'helmet+5', two_hand: 'bow+9', body: 'robe+1' });
        expect(gearOf(lab.buildLabyrinthPlayerDTO(8))).toEqual({ off_hand: 'shield+3', body: 'robe+1' });
        expect(lab._keptGearPart(7)).toContain('/items/bow+9');
        expect(lab._keptGearPart(8)).not.toContain('bow');
    });

    test('a blank belt and a partial talisman map: worn belt, the other slots keep theirs, one past the belt out of the key', () => {
        wear({ dragon_belt: 2 });
        live.talismans = [talisman(1, 2, 1), talisman(2, 3, 2), talisman(3, 6), talisman(4, 5, 3)];
        save({
            7: loadout('Partial', { helmet: 5 }, { 1: 3, 2: 0, 3: 0 }),
            8: loadout('All blank', { helmet: 5 }, { 1: 0, 2: 0, 3: 0 }),
        });
        const partial = lab.buildLabyrinthPlayerDTO(7);
        expect(partial.equipment['/equipment_types/belt']).toEqual({ hrid: TWO_SLOTS, enhancementLevel: 2 });
        expect(gradesOf(partial)).toEqual({ 1: 6, 2: 3, 3: 5 });
        expect(gradesOf(lab.buildLabyrinthPlayerDTO(8))).toEqual({});
        // The key names the kept one and not the loadout's own, which the fingerprint covers
        expect(lab._keptGearPart(7)).toMatch(/:ktl=2:\/talisman_modifiers\/armor@3$/);
        expect(lab._keptGearPart(8)).not.toContain('ktl');
    });

    test('a skilling room counts the talismans slotted once its loadout is on', () => {
        const milk = (id, slotIndex) => ({
            ...talisman(id, 3, slotIndex),
            talismanTypeHrid: '/talisman_types/skilling',
            modifiers: [{ hrid: '/talisman_modifiers/milking_speed', grade: 3 }],
        });
        wear({ dragon_belt: 0 });
        live.talismans = [milk(1, 1), milk(2, 2)];
        const speed = (map) => {
            save({ 7: loadout('Milk', { brush: 0 }, map) }, { labyrinthLoadoutMilking: 7 });
            return lab.getSkillingMetrics('milking', '/action_types/milking').actionSpeedBonus;
        };
        const [both, one, none] = [speed(undefined), speed({ 1: 0, 2: 1, 3: 0 }), speed({ 1: 0, 2: 0, 3: 0 })];
        expect(none).toBeCloseTo(0.2, 10);
        expect(one).toBeGreaterThan(none);
        // Slot 1 moved to slot 2, so its old place is empty; with no map both count
        expect(both - none).toBeCloseTo(2 * (one - none), 10);
    });
});

test('a talisman change is heard: it can change what a loadout keeps', async () => {
    wear({ dragon_belt: 0 });
    save({ 7: loadout('Blank', { helmet: 5 }) });
    await lab.initialize();
    const heard = vi.spyOn(lab, '_onBuffInputsChanged').mockResolvedValue();
    for (const handler of live.on.talismans_updated || []) handler({});
    expect(heard).toHaveBeenCalled();
    lab.disable();
    expect(lab._keptGearBaseline).toBeNull();
});

describe('the clear rate saved for a room', () => {
    test('a loadout that keeps nothing a fight reads has the key and the record it always had', async () => {
        wear({ brush: 4, collectors_boots: 3, necklace: 9, helmet: 1, dragon_belt: 5 });
        live.talismans = [talisman(1, 2, 1), talisman(2, 3, 2), talisman(3, 6, 3)];
        save({ 7: loadout('Full', FULL, { 1: 2, 2: 1, 3: 0 }) });
        // As 3.106.0 writes it
        const key = '/monsters/rat:130:7:0.5pp::fullabil::gd=v1';
        expect(lab.buildCombatCacheKey(RAT, 130, null, 0.5)).toBe(key);
        const result = await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect(result).not.toHaveProperty('keptGear');
        wear({ collectors_boots: 9, necklace: 2 });
        expect(lab.peekCombatClear(RAT, 130, { precisionPct: 0.5 })).toBeTruthy();
        expect(lab._markGearChanged(document.createElement('div'), result)).toBe(false);
        expect(lab.staleCombatCacheRooms()).toEqual([]);
    });

    test('a record from before is not used for a loadout with a kept piece, once; then each piece has its own', async () => {
        wear({ necklace: 7 });
        save({ 7: loadout('Blank', { helmet: 5 }), 8: loadout('Full', FULL) });
        const old = (hrid, id) => ({
            key: `${hrid}:130:${id}:0.5pp::fullabil::gd=v1`,
            result: { clearChance: 0.1, trials: 50, monsterHrid: hrid, type: 'combat', roomLevel: 130 },
            computedAt: Date.now(),
            snapshotFingerprint: lab._snapshotContentFingerprint(),
            scriptVersion: simBuild(),
        });
        const { characterKey } = await import('../../utils/character-key.js');
        stored.map.set(characterKey('labyrinthCombatSimCache'), { version: 3, entries: [old(RAT, 7), old(BAT, 8)] });
        await lab._loadCombatCache();
        expect(lab.combatCache.size).toBe(2);
        expect(lab.peekCombatClear(BAT, 130, { precisionPct: 0.5 })?.clearChance).toBe(0.1);
        expect(lab.peekCombatClear(RAT, 130, { precisionPct: 0.5 })).toBeNull();
        expect(lab.staleCombatCacheRooms()).toEqual([`${RAT}:130`]);

        const run = () => lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect((await run()).clearChance).toBe(0.8);
        expect(lab.staleCombatCacheRooms()).toEqual([]);
        await run();
        expect(sim.dtos).toHaveLength(1);
        wear({ necklace: 8 });
        expect(lab.staleCombatCacheRooms()).toEqual([`${RAT}:130`]);
        await run();
        expect(sim.dtos.map((dto) => gearOf(dto).neck)).toEqual(['necklace+7', 'necklace+8']);
        wear({ necklace: 7 });
        await run();
        expect(sim.dtos).toHaveLength(2);
    });

    test('a badge already drawn is marked when the kept piece, or a kept talisman, is swapped', async () => {
        wear({ dragon_belt: 0, necklace: 7 });
        live.talismans = [talisman(1, 2, 1)];
        save({ 7: loadout('Blank', { helmet: 5 }) });
        const result = await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        const marked = () => lab._markGearChanged(document.createElement('div'), result);
        expect(marked()).toBe(false);
        wear({ dragon_belt: 0 });
        expect(marked()).toBe(true);
        wear({ dragon_belt: 0, necklace: 7 });
        expect(marked()).toBe(false);
        // A reroll keeps the id
        live.talismans = [talisman(1, 3, 1)];
        expect(marked()).toBe(true);
    });

    test.each([
        ['as the game has it', (belt) => belt],
        [
            'a belt with no combat figures of its own',
            (belt) => ({ ...belt, combatStats: {}, combatEnhancementBonuses: {} }),
        ],
    ])('a kept belt under a loadout naming its own talismans: %s', async (_name, shape) => {
        live.init.itemDetailMap = Object.fromEntries(
            Object.entries(ITEMS).map(([hrid, item]) => [
                hrid,
                hrid.includes('_belt') ? { ...item, equipmentDetail: shape(item.equipmentDetail) } : item,
            ])
        );
        live.talismans = [talisman(1, 2), talisman(2, 3), talisman(3, 6)];
        save({ 7: loadout('Own talismans', { helmet: 5 }, { 1: 1, 2: 2, 3: 3 }) });
        wear({ orions_belt: 0 });
        const result = await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect(gradesOf(sim.dtos[0])).toEqual({ 1: 2, 2: 3, 3: 6 });
        for (const belt of [{ dragon_belt: 0 }, { orions_belt: 5 }, {}]) {
            wear(belt);
            expect(lab._markGearChanged(document.createElement('div'), result)).toBe(true);
            expect(lab.peekCombatClear(RAT, 130, { precisionPct: 0.5 })).toBeNull();
        }
        wear({ orions_belt: 0 });
        expect(lab.peekCombatClear(RAT, 130, { precisionPct: 0.5 })).toBeTruthy();
    });

    test('EXP / Room follows a kept experience piece at once, in rooms on worn gear too', async () => {
        const charm = piece('neck', { combatExperience: 0.5 });
        live.init.itemDetailMap = { ...ITEMS, '/items/necklace': charm };
        live.init.combatStyleDetailMap = {
            '/combat_styles/smash': { skillExpMap: { '/skills/attack': 1, '/skills/melee': 1 } },
        };
        const xp = (hrid) => lab.peekCombatClear(hrid, 130, { precisionPct: 0.5 })?.xpPerRoom;
        save({ 7: loadout('Blank', { helmet: 5 }) }, { labyrinthLoadoutBat: 0 });
        wear({ necklace: 0 });
        const worn = [lab._liveBuildExperience(RAT), lab._liveBuildExperience(BAT)];
        wear({});
        const bare = [lab._liveBuildExperience(RAT), lab._liveBuildExperience(BAT)];
        expect(worn.map((b) => b.wisdom)).toEqual([0.5, 0.5]);
        expect(bare.map((b) => b.wisdom)).toEqual([0, 0]);
        await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect(xp(RAT)).toBeCloseTo(6500, 6);
        wear({ necklace: 0 });
        await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect(xp(RAT)).toBeCloseTo(9750, 6);
    });

    test('over the limit, results for gear no longer kept leave the saved cache first', async () => {
        save({ 7: loadout('Blank', { helmet: 5 }), 8: loadout('Full', FULL) });
        await lab.computeCombatClear(BAT, 130, { precisionPct: 0.5 });
        const full = lab.buildCombatCacheKey(BAT, 130, null, 0.5);
        lab._combatCacheMeta.get(full).computedAt = 1;
        for (let level = 0; level <= 210; level++) {
            wear({ necklace: level });
            const key = lab.buildCombatCacheKey(RAT, 130, null, 0.5);
            lab.combatCache.set(key, { monsterHrid: RAT, keptGear: lab._keptGearPart(7) });
            lab._combatCacheMeta.set(key, { computedAt: 1000 + level, snapshotFingerprint: 'x', scriptVersion: null });
        }
        wear({ necklace: 0 });
        lab._combatCacheDirty = true;
        expect(lab._flushCombatCache()).toBe(true);
        await Promise.resolve();
        const saved = [...stored.map.values()].find((v) => v?.entries).entries;
        expect(saved).toHaveLength(200);
        const keys = saved.map((e) => e.key);
        expect(keys).toContain(full);
        expect(keys).toContain(lab.buildCombatCacheKey(RAT, 130, null, 0.5));
        // The rest as before: the newest stay, newest first
        expect(keys[0]).toContain('necklace+210');
        expect(keys.some((k) => /necklace\+[1-9]$/.test(k))).toBe(false);
    });

    test('a result at another precision does not answer for the one drawn with other gear', async () => {
        save({ 7: loadout('Blank', { helmet: 5 }) });
        wear({ necklace: 7 });
        await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        wear({ necklace: 8 });
        await lab.computeCombatClear(RAT, 130, { precisionPct: 1 });
        expect(lab.staleCombatCacheRooms()).toEqual([`${RAT}:130`]);
        await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect(lab.staleCombatCacheRooms()).toEqual([]);
    });

    test('a swap while the sim runs files the result under the piece it was simmed with', async () => {
        wear({ necklace: 7 });
        save({ 7: loadout('Blank', { helmet: 5 }) });
        sim.during = () => wear({ necklace: 8 });
        const result = await lab.computeCombatClear(RAT, 130, { precisionPct: 0.5 });
        expect(result.keptGear).toContain('necklace+7');
        expect(lab.peekCombatClear(RAT, 130, { precisionPct: 0.5 })).toBeNull();
        expect(lab._markGearChanged(document.createElement('div'), result)).toBe(true);
        wear({ necklace: 7 });
        expect(lab.peekCombatClear(RAT, 130, { precisionPct: 0.5 })).toBeTruthy();
    });

    test('a kept-piece swap drops the recommendations of the rooms that keep it, and redraws the table', async () => {
        wear({ necklace: 7 });
        save({ 7: loadout('Blank', { helmet: 5 }), 8: loadout('Full', FULL) });
        document.body.innerHTML = [RAT, BAT]
            .map((hrid) => `<div class="LabyrinthPanel_skipThreshold_x" data-hrid="${hrid}"></div>`)
            .join('');
        vi.spyOn(lab, 'extractRoomHrid').mockImplementation((el) => el.getAttribute('data-hrid'));
        vi.spyOn(lab, 'findRecommendedThresholdCombat').mockResolvedValue(6);
        vi.spyOn(lab, 'getCombatSkipThreshold').mockReturnValue(5);
        const redraw = vi.spyOn(lab, 'injectOverlays').mockImplementation(() => {});
        await lab.runRecommendations();
        expect([...lab.recommendations.keys()]).toEqual([RAT, BAT]);
        await lab._onBuffInputsChanged();
        expect(redraw).not.toHaveBeenCalled();
        wear({ necklace: 8 });
        await lab._onBuffInputsChanged();
        expect([...lab.recommendations.keys()]).toEqual([BAT]);
        expect(redraw).toHaveBeenCalledTimes(1);
    });

    test('a swap while Recommend runs searches the rooms before it again', async () => {
        wear({ necklace: 7 });
        save({ 7: loadout('Blank', { helmet: 5 }), 8: loadout('Full', FULL) });
        document.body.innerHTML = [RAT, BAT]
            .map((hrid) => `<div class="LabyrinthPanel_skipThreshold_x" data-hrid="${hrid}"></div>`)
            .join('');
        vi.spyOn(lab, 'extractRoomHrid').mockImplementation((el) => el.getAttribute('data-hrid'));
        vi.spyOn(lab, 'getCombatSkipThreshold').mockReturnValue(5);
        const searched = [];
        vi.spyOn(lab, 'findRecommendedThresholdCombat').mockImplementation(async (hrid) => {
            searched.push(hrid);
            if (searched.length === 2) {
                wear({ necklace: 8 });
                lab._invalidateIfInputsChanged();
            }
            return live.worn.get('/item_locations/neck').enhancementLevel;
        });
        await lab.runRecommendations();
        expect(searched).toEqual([RAT, BAT, RAT, BAT]);
        expect(lab.recommendations.get(RAT).threshold).toBe(8);
    });
});
