import { describe, test, expect, vi, beforeEach } from 'vitest';

/** Prices by `hrid|level`, per side; anything absent is unpriced */
const prices = vi.hoisted(() => ({ buy: {}, sell: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: { getInventory: () => null, getInitClientData: () => null, characterData: {} },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: vi.fn((cache) => cache),
    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    recomputeLevelGapDebuffs: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 20,
    applyGuildBuffLevel: () => [],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    calculateValueAfterTax: (price, rate = 0.04) => price * (1 - rate),
    outputTaxRate: (rate = 0.04) => rate,
    resolveItemPrice: vi.fn((hrid, { enhancementLevel = 0, side = 'sell' } = {}) => {
        const price = prices[side === 'buy' ? 'buy' : 'sell'][`${hrid}|${enhancementLevel}`];
        return price == null
            ? { price: null, missing: true, custom: false, estimated: false }
            : { price, missing: false, custom: false, estimated: false };
    }),
}));

import {
    Holdings,
    MIN_SWITCH_HOURS,
    buildKitForMatch,
    buildSwitchedKit,
    listSwitchWeapons,
    priceSwitch,
    runSwitchSims,
    switchRows,
    bestZone,
    scoreFigures,
    worthNextTier,
    runZoneSweep,
    sweepRunCeiling,
    sweepZonesFrom,
    weaponItemLevels,
    weaponStyleKey,
    weaponsForStyle,
} from './weapon-switch.js';

import { ladderScoreRows } from '../../utils/zone-score.js';
import {
    BODY,
    CHARM,
    FEET,
    MAIN,
    OFF,
    TWO,
    gameData,
    inventory,
    learned,
    slasher,
    trig,
} from './__fixtures__/weapon-switch-fixture.js';

const self =
    (dto, items = inventory) =>
    () =>
        new Holdings({ dto, isSelf: true, items, abilities: learned, details: gameData().itemDetailMap });

beforeEach(() => {
    prices.buy = {};
    prices.sell = {};
});

describe('styles', () => {
    test('groups weapons as the game does: melee by damage, bulwark apart, magic by element', () => {
        const data = gameData();
        const key = (hrid) => weaponStyleKey(hrid, data.itemDetailMap[hrid]);
        expect(key('/items/taurus_slasher')).toBe('slash');
        expect(key('/items/griffin_bulwark')).toBe('bulwark');
        expect(key('/items/chaotic_flail')).toBe('smash');
        expect(key('/items/blazing_trident')).toBe('magic_fire');
        expect(key('/items/cursed_bow')).toBe('ranged');
    });

    test('a weapon the character cannot wear is listed greyed with why', () => {
        const rows = listSwitchWeapons(slasher(), gameData());
        const trident = rows.find((row) => row.hrid === '/items/blazing_trident');
        expect(trident.wearable).toBe(false);
        expect(trident.unmet).toEqual(['Magic 95 (has 50)']);
        expect(rows.find((row) => row.hrid === '/items/taurus_slasher').isCurrent).toBe(true);
    });

    test('a style whose every weapon is unwearable offers none and says why', () => {
        const out = weaponsForStyle(slasher(), gameData(), 'magic_fire', {
            match: 'equivalent',
            makeHoldings: self(slasher()),
        });
        expect(out.weapons).toEqual([]);
        expect(out.unwearable).toEqual([
            { hrid: '/items/blazing_trident', name: 'Blazing Trident', unmet: ['Magic 95 (has 50)'] },
        ]);
    });
});

describe('a style with one-handed and two-handed weapons at one tier', () => {
    const none = (dto) => () => new Holdings({ dto, isSelf: true, items: [], abilities: [] });
    const keys = (dto, tier) => switchRows(dto, gameData(), tier).map((row) => row.key);
    const pick = (dto, styleKey, hand, options = {}) =>
        weaponsForStyle(dto, gameData(), styleKey, {
            match: 'equivalent',
            hand,
            makeHoldings: none(dto),
            ...options,
        }).weapons;
    const swordsman = () => {
        const dto = slasher();
        delete dto.equipment[TWO];
        dto.equipment[MAIN] = { hrid: '/items/regal_sword', enhancementLevel: 10 };
        return dto;
    };

    test('gets a row per hand; a style with one hand at the tier keeps one row', () => {
        // Cursed Bow (two-handed) and Sundering Crossbow (one-handed) are both ranged 95
        expect(keys(slasher()).sort()).toEqual([
            'bulwark',
            'magic_fire',
            'ranged:main_hand',
            'ranged:two_hand',
            'slash:main_hand',
            'smash',
            'stab',
        ]);
        // At 85 ranged has only the two-handed Vampiric Bow, and slash has nothing
        expect(keys(slasher(), 85).sort()).toEqual(['bulwark', 'magic_fire', 'ranged', 'smash', 'stab']);
    });

    test("the worn weapon's own hand is never a row, its style's other hand is", () => {
        expect(keys(slasher()).filter((key) => key.startsWith('slash'))).toEqual(['slash:main_hand']);
        // A 95 sword worn: the only two-handed slash weapon is a tier below, so Best lists none
        expect(keys(swordsman()).filter((key) => key.startsWith('slash'))).toEqual([]);
        expect(keys(swordsman(), 90).filter((key) => key.startsWith('slash'))).toEqual(['slash:two_hand']);
        expect(pick(swordsman(), 'slash', TWO, { tier: 90 })).toEqual(['/items/taurus_slasher']);
    });

    test('each hand picks its own weapon, an unpriced one included', () => {
        const dto = slasher();
        prices.buy['/items/sundering_crossbow|10'] = 5e6;
        // Unsplit, the priced crossbow always won and the unpriced bow never ran
        expect(pick(dto, 'ranged', null)).toEqual(['/items/sundering_crossbow']);
        expect(pick(dto, 'ranged', MAIN)).toEqual(['/items/sundering_crossbow']);
        expect(pick(dto, 'ranged', TWO)).toEqual(['/items/cursed_bow']);
        expect(pick(dto, 'ranged', TWO, { match: 'held' })).toEqual(['/items/cursed_bow']);
        expect(pick(dto, 'ranged', TWO, { match: 'budget' }).sort()).toEqual(['/items/cursed_bow']);
    });

    test('a held copy fills its own hand only', () => {
        const dto = slasher();
        const held = { match: 'held', makeHoldings: self(dto) };
        expect(pick(dto, 'ranged', TWO, held)).toEqual(['/items/cursed_bow_refined']);
        expect(pick(dto, 'ranged', MAIN, held)).toEqual(['/items/sundering_crossbow']);
    });

    test('a style nothing of which can be worn is one row that does not run', () => {
        const row = switchRows(slasher(), gameData()).find((r) => r.styleKey === 'magic_fire');
        expect(row).toEqual({
            key: 'magic_fire',
            styleKey: 'magic_fire',
            hand: null,
            label: 'Magic (Fire)',
            runnable: false,
        });
        expect(switchRows(slasher(), gameData(), 85).filter((r) => r.runnable)).toHaveLength(1);
    });
});

describe('Tier picks the item level, Match the copy', () => {
    const none = (dto) => () => new Holdings({ dto, isSelf: true, items: [], abilities: [] });
    const style = (dto, styleKey, match, tier, makeHoldings = none(dto)) =>
        weaponsForStyle(dto, gameData(), styleKey, { match, tier, makeHoldings });

    test('the weapon item levels in game data are the fixed Tier choices', () => {
        expect(weaponItemLevels(gameData())).toEqual([85, 90, 95]);
    });

    test('Best you can wear (the default): the highest item level, plain for a plain worn weapon', () => {
        const dto = slasher();
        prices.buy['/items/cursed_bow|10'] = 6e6;
        const out = weaponsForStyle(dto, gameData(), 'ranged', { match: 'equivalent', makeHoldings: none(dto) });
        expect(out).toMatchObject({ weapons: ['/items/cursed_bow'], itemLevel: 95 });
    });

    test('★ only for a worn ★; Held uses a held copy at the tier whichever kind it is', () => {
        const star = slasher({ refined: true });
        expect(style(star, 'ranged', 'equivalent', 'best').weapons).toEqual(['/items/cursed_bow_refined']);
        // Plain worn, but the ★ +10 is held at the tier
        const dto = slasher();
        expect(style(dto, 'ranged', 'held', 'best', self(dto)).weapons).toEqual(['/items/cursed_bow_refined']);
        // Nothing held: the plain bow of the tier, bought at +0
        expect(style(dto, 'ranged', 'held', 'best').weapons).toEqual(['/items/cursed_bow']);
    });

    test('Same as worn: the nearest item level to the worn weapon, the higher on a tie', () => {
        // Taurus is 90: the 85 and 95 bows are both 5 away
        expect(style(slasher(), 'ranged', 'held', 'worn')).toMatchObject({ itemLevel: 95 });
    });

    test('a fixed item level: that tier, or a greyed reason when the style has none there', () => {
        const dto = slasher();
        expect(style(dto, 'ranged', 'held', 85)).toMatchObject({ weapons: ['/items/vampiric_bow'], itemLevel: 85 });
        expect(style(dto, 'ranged', 'held', '85').weapons).toEqual(['/items/vampiric_bow']);
        expect(style(dto, 'stab', 'held', 85)).toEqual({
            weapons: [],
            unwearable: [],
            itemLevel: 85,
            reason: 'no weapon of this style at item level 85',
        });
        // The tier exists but cannot be worn: listed with why
        // (Ranged 80: the 95 crossbow can be worn, the 85 bow cannot)
        const lowRanged = { ...dto, rangedLevel: 80 };
        expect(style(lowRanged, 'ranged', 'held', 85)).toMatchObject({
            weapons: [],
            unwearable: [{ hrid: '/items/vampiric_bow', unmet: ['Ranged 85 (has 80)'] }],
        });
    });

    test('Held with Best you can wear: the best held weapon of the style at any tier, at its level', async () => {
        const dto = slasher();
        const items = [
            {
                itemHrid: '/items/vampiric_bow',
                enhancementLevel: 6,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const held = () => new Holdings({ dto, isSelf: true, items, details: gameData().itemDetailMap });
        expect(style(dto, 'ranged', 'held', 'best', held)).toMatchObject({
            weapons: ['/items/vampiric_bow'],
            itemLevel: 85,
        });
        const { kit } = await buildKitForMatch(dto, ['/items/vampiric_bow'], gameData(), {
            match: 'held',
            makeHoldings: held,
            pricing: { gameData: gameData(), isSelf: true, taxRate: 0.04 },
        });
        expect(kit.weapon).toMatchObject({ level: 6, held: true });
    });

    test('Held with Best you can wear and nothing of the style held: the top tier at +0', () => {
        expect(style(slasher(), 'ranged', 'held', 'best')).toMatchObject({
            weapons: ['/items/cursed_bow'],
            itemLevel: 95,
        });
        // Same as worn keeps to its tier even when a lower one is held
        const dto = slasher();
        const items = [
            {
                itemHrid: '/items/vampiric_bow',
                enhancementLevel: 6,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const held = () => new Holdings({ dto, isSelf: true, items, details: gameData().itemDetailMap });
        expect(style(dto, 'ranged', 'held', 'worn', held).weapons).toEqual(['/items/cursed_bow']);
    });

    test('Same total cost searches the tier only, ★ first', () => {
        const star = slasher({ refined: true });
        expect(style(star, 'ranged', 'budget', 'best').weapons).toEqual(['/items/cursed_bow_refined']);
        expect(style(slasher(), 'ranged', 'budget', 85).weapons).toEqual(['/items/vampiric_bow']);
    });
});

describe('Compare: the gear follows the picked weapon', () => {
    test("the off hand and style gear are matched to the picked weapon's item level and kind", () => {
        const dto = slasher();
        const none = () => new Holdings({ dto, isSelf: true, items: [], abilities: [] });
        // Worn plate is item level 95: by default the 95 tunic, following an 85 bow the 85 one
        expect(
            buildSwitchedKit(dto, '/items/vampiric_bow', gameData(), { holdings: none() }).dto.equipment[BODY]
        ).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 8 });
        const follow = buildSwitchedKit(dto, '/items/vampiric_bow', gameData(), {
            holdings: none(),
            gearFollowsWeapon: true,
        });
        expect(follow.dto.equipment[BODY].hrid).toBe('/items/revenant_tunic');
        // A ★ weapon brings the ★ piece of its tier
        const star = buildSwitchedKit(dto, '/items/cursed_bow_refined', gameData(), {
            holdings: none(),
            gearFollowsWeapon: true,
        });
        expect(star.dto.equipment[BODY].hrid).toBe('/items/kraken_tunic_refined');
    });
});

describe('the zones an all-zones sweep runs', () => {
    const zones = [
        { hrid: '/actions/combat/a', name: 'A', maxSpawnCount: 3, maxDifficulty: 5 },
        { hrid: '/actions/combat/b', name: 'B', maxSpawnCount: 2, maxDifficulty: 2 },
        { hrid: '/actions/combat/rat', name: 'Rat', maxSpawnCount: 1, maxDifficulty: 5 },
        { hrid: '/actions/combat/den', name: 'Den', maxSpawnCount: 5, maxDifficulty: 2, isDungeon: true },
    ];

    test('real zones only: ticked ones, or all when none (or only a dungeon) is ticked', () => {
        expect(sweepZonesFrom(zones, [])).toEqual({
            zones: [
                { zoneHrid: '/actions/combat/a', name: 'A', maxTier: 5 },
                { zoneHrid: '/actions/combat/b', name: 'B', maxTier: 2 },
            ],
            source: 'all',
            ignored: 0,
        });
        expect(sweepZonesFrom(zones, ['/actions/combat/b', '/actions/combat/den', '/actions/combat/rat'])).toEqual({
            zones: [{ zoneHrid: '/actions/combat/b', name: 'B', maxTier: 2 }],
            source: 'ticked',
            ignored: 2,
        });
        expect(sweepZonesFrom(zones, ['/actions/combat/den']).source).toBe('all');
        // Only a dungeon ticked: every zone runs, and the label can say the ticked box was left out
        expect(sweepZonesFrom(zones, ['/actions/combat/den']).ignored).toBe(1);
        expect(sweepRunCeiling(sweepZonesFrom(zones, []).zones, 3)).toBe(3 * (6 + 3));
    });

    test('the climb ends when both XP and profit fall, never for deaths alone', () => {
        const m = (xpPerHour, profitPerHour, deathsPerHour = 0, encountersPerHour = 4) => ({
            xpPerHour,
            profitPerHour,
            deathsPerHour,
            encountersPerHour,
        });
        expect(worthNextTier(m(10, 10, 5), null)).toBe(true);
        expect(worthNextTier(m(20, 5, 5), m(10, 10))).toBe(true);
        expect(worthNextTier(m(5, 20), m(10, 10))).toBe(true);
        expect(worthNextTier(m(10, 5), m(10, 10))).toBe(true);
        expect(worthNextTier(m(5, 5), m(10, 10))).toBe(false);
        // A loss that shrinks is a gain
        expect(worthNextTier(m(5, -5), m(10, -10))).toBe(true);
        expect(worthNextTier(m(0, 0, 0, 0), null)).toBe(false);
        expect(worthNextTier(null, null)).toBe(false);
    });

    const f = (zone, tier, profitPerHour, xpPerHour, dps, deathsPerHour = 0) => ({
        zoneHrid: zone,
        tier,
        metrics: { profitPerHour, xpPerHour, dps, deathsPerHour },
    });

    test('the best zone by each sort, a tier with deaths included', () => {
        const figures = [
            f('a', 0, 10, 300, 5),
            f('a', 1, 30, 100, 6),
            f('b', 0, 20, 200, 9),
            f('b', 1, 40, 90, 8, 0.5),
        ];
        expect(bestZone(figures, 'profit')).toMatchObject({ zoneHrid: 'b', tier: 1 });
        expect(bestZone(figures, 'xp')).toMatchObject({ zoneHrid: 'a', tier: 0 });
        expect(bestZone(figures, 'dps')).toMatchObject({ zoneHrid: 'b', tier: 0 });
        expect(bestZone([], 'profit')).toBeNull();
    });

    test("every kit's zone tiers are scored in one pool, as rows of one All Zones table", () => {
        const pool = new Map([
            ['current', [f('a', 0, 10, 10, 1), f('a', 1, 30, 30, 1)]],
            ['other', [f('a', 0, 20, 20, 1), f('a', 1, 0, 40, 1)]],
            ['none', []],
        ]);
        const scored = scoreFigures(pool, ladderScoreRows);
        // XP ladder 40 30 20 10, profit ladder 30 20 10 0
        expect(scored.get('current').map((x) => x.metrics.score)).toEqual([17, 83]);
        expect(scored.get('other').map((x) => x.metrics.score)).toEqual([50, 50]);
        expect(scored.get('none')).toEqual([]);
        // Equal Scores: the more profitable tier
        expect(bestZone(scored.get('other'), 'score')).toMatchObject({ tier: 0 });
        // The sweep's own figures are left as they were
        expect(pool.get('current')[0].metrics).not.toHaveProperty('score');
        // The scale is the caller's: rows carry what `scoreAllZoneRows` reads
        const rows = [];
        scoreFigures(pool, (list) => rows.push(...list));
        expect(rows[1]).toMatchObject({ totalXP: 30, profitDay: 30 * 24 });
    });
});

describe('what a player holds', () => {
    const row = (itemHrid, count, enhancementLevel = 0) => ({
        itemHrid,
        enhancementLevel,
        count,
        itemLocationHrid: '/item_locations/inventory',
    });

    test('a stack counts as copies, each level listed once, each copy taken once', () => {
        const dto = slasher();
        const items = [row('/items/cursed_bow', 3, 7), row('/items/cursed_bow', 1, 3)];
        const holdings = new Holdings({ dto, isSelf: true, items, details: gameData().itemDetailMap });
        expect(holdings.levels('/items/cursed_bow')).toEqual([7, 3]);
        expect([holdings.take('/items/cursed_bow'), holdings.take('/items/cursed_bow', 7)]).toEqual([7, 7]);
        expect(holdings.take('/items/cursed_bow', 7)).toBe(7);
        expect(holdings.levels('/items/cursed_bow')).toEqual([3]);
        expect(holdings.take('/items/cursed_bow', 7)).toBeNull();
        // A copy has its own count: taking from it leaves the original whole
        const fresh = new Holdings({ dto, isSelf: true, items, details: gameData().itemDetailMap });
        const copy = fresh.clone();
        copy.take('/items/cursed_bow', 3);
        expect(fresh.levels('/items/cursed_bow')).toEqual([7, 3]);
        expect(copy.levels('/items/cursed_bow')).toEqual([7]);
    });

    test('only equipment is held: coins and materials are not kept', () => {
        const dto = slasher();
        const items = [row('/items/coin', 5), row('/items/cursed_bow', 1, 3)];
        const holdings = new Holdings({ dto, isSelf: true, items, details: gameData().itemDetailMap });
        expect(holdings.levels('/items/coin')).toEqual([]);
        expect(holdings.levels('/items/cursed_bow')).toEqual([3]);
    });

    test('stacks in the trillions build (12T coins froze the tab for minutes, then threw)', async () => {
        const dto = slasher();
        const items = [
            row('/items/coin', 5e12),
            row('/items/cursed_bow', 1e13, 10),
            row('/items/kraken_tunic', 1e13, 8),
        ];
        const details = gameData().itemDetailMap;
        const base = new Holdings({ dto, isSelf: true, items, abilities: learned, details });
        expect(base.levels('/items/cursed_bow')).toEqual([10]);
        const out = await buildKitForMatch(dto, ['/items/cursed_bow'], gameData(), {
            match: 'equivalent',
            makeHoldings: () => base.clone(),
            pricing: { gameData: gameData(), isSelf: true, taxRate: 0.04 },
        });
        expect(out.kit.weapon).toMatchObject({ level: 10, held: true });
        expect(out.kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 8 });
    });
});

describe('the switched kit', () => {
    test('equivalent tier: a two-hander for a bow swaps abilities, triggers, gear, charm and coffee', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)() });
        expect(kit.ok).toBe(true);
        // +10 worn: a bow held only at +3 and +7 is bought at +10
        expect(kit.weapon).toEqual({ hrid: '/items/cursed_bow', slot: TWO, level: 10, held: false });
        expect(kit.dto.equipment[TWO]).toEqual({ hrid: '/items/cursed_bow', enhancementLevel: 10 });
        expect(kit.offHand).toEqual({ action: 'none' });
        // Plate +8 → the plain tunic of its tier at +8 (the held +5 is not that level; the ★ is not plain)
        expect(kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 8 });
        expect(kit.dto.equipment[CHARM]).toEqual({ hrid: '/items/expert_ranged_charm', enhancementLevel: 0 });
        // Defensive boots fit anybody and stay
        expect(kit.dto.equipment[FEET]).toEqual({ hrid: '/items/pathbreaker_boots', enhancementLevel: 5 });

        // Each new ability at the level of the one it replaces, from the held level with the books for the rest
        const [aura, slot1, slot2, slot3] = kit.dto.abilities;
        expect(aura).toEqual({ hrid: '/abilities/critical_aura', level: 50, triggers: trig('current_hp') });
        expect(slot1).toEqual({ hrid: '/abilities/pestilent_shot', level: 60, triggers: trig('current_mp') });
        // Its trigger named the aura that left: the new ability starts on its defaults
        expect(slot2).toEqual({ hrid: '/abilities/steady_shot', level: 40, triggers: null });
        // Kept, but its trigger watched the coffee that left
        expect(slot3).toEqual({ hrid: '/abilities/precision', level: 30, triggers: null });
        expect(kit.triggerResets).toEqual([
            {
                kind: 'ability',
                index: 3,
                hrid: '/abilities/precision',
                condition: '/combat_trigger_conditions/melee_coffee',
            },
        ]);
        expect(kit.dto.drinks[0].hrid).toBe('/items/ranged_coffee');
        // Books from the XP table and each book's own XP: (49000 - 19000) / 400, (59000 - 34000) / 500,
        // (39000 - 9000) / 250
        expect(kit.learns.map((l) => [l.hrid, l.fromLevel, l.level, l.books])).toEqual([
            ['/abilities/critical_aura', 20, 50, 75],
            ['/abilities/pestilent_shot', 35, 60, 50],
            ['/abilities/steady_shot', 10, 40, 120],
        ]);
        expect(kit.buys.map((b) => `${b.hrid}+${b.level}`)).toEqual([
            '/items/cursed_bow+10',
            '/items/kraken_tunic+8',
            '/items/expert_ranged_charm+0',
        ]);
        expect(kit.sells.map((s) => `${s.hrid}+${s.level}`).sort()).toEqual([
            '/items/expert_melee_charm+0',
            '/items/maelstrom_plate_body+8',
            '/items/taurus_slasher+10',
        ]);
        // The original is untouched
        expect(dto.equipment[TWO].hrid).toBe('/items/taurus_slasher');
    });

    test('held, else +0: the best held copy of duplicates, the held gear, nothing bought above +0', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)(), match: 'held' });
        expect(kit.weapon).toMatchObject({ level: 7, held: true });
        expect(kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 5 });
        expect(kit.buys.map((b) => `${b.hrid}+${b.level}`)).toEqual(['/items/expert_ranged_charm+0']);
        // Abilities at the level held, no books
        expect(kit.dto.abilities.slice(0, 3).map((a) => a.level)).toEqual([20, 35, 10]);
        expect(kit.learns).toEqual([]);
    });

    test('held: a skilling charm in the bag never stands in for the combat charm the new style needs', () => {
        const dto = slasher();
        const data = gameData();
        // The game's shape: a skilling charm has empty combat stats and requires a skill no combat build states
        data.itemDetailMap['/items/grandmaster_cooking_charm'] = {
            name: 'Grandmaster Cooking Charm',
            itemLevel: 100,
            isTradable: true,
            equipmentDetail: {
                type: CHARM,
                combatStats: {},
                noncombatStats: { cookingExperience: 0.08 },
                levelRequirements: [{ skillHrid: '/skills/cooking', level: 125 }],
            },
        };
        data.itemDetailMap['/items/expert_stamina_charm'] = {
            ...data.itemDetailMap['/items/expert_melee_charm'],
            name: 'Stamina Charm',
            equipmentDetail: { type: CHARM, combatStats: { focusTraining: '/skills/stamina' }, levelRequirements: [] },
        };
        const row = (itemHrid) => ({
            itemHrid,
            enhancementLevel: 3,
            count: 3,
            itemLocationHrid: '/item_locations/inventory',
        });
        const build = (items) =>
            buildSwitchedKit(dto, '/items/cursed_bow', data, {
                match: 'held',
                holdings: new Holdings({ dto, isSelf: true, items, abilities: learned, details: data.itemDetailMap }),
            });
        const cooking = build([row('/items/grandmaster_cooking_charm')]);
        expect(cooking.dto.equipment[CHARM]).toEqual({ hrid: '/items/expert_ranged_charm', enhancementLevel: 0 });
        expect(cooking.buys.map((b) => b.hrid)).toContain('/items/expert_ranged_charm');
        // A held charm of a combat skill every style trains still serves
        const stamina = build([row('/items/grandmaster_cooking_charm'), row('/items/expert_stamina_charm')]);
        expect(stamina.dto.equipment[CHARM]).toEqual({ hrid: '/items/expert_stamina_charm', enhancementLevel: 3 });
    });

    test('an ability not held is offered only when its book can be read at the Intelligence level', () => {
        const data = gameData();
        data.itemDetailMap['/items/puncture'].abilityBookDetail.levelRequirements = [
            { skillHrid: '/skills/intelligence', level: 50 },
        ];
        const build = (over, abilities = []) => {
            const dto = { ...slasher(), ...over };
            return buildSwitchedKit(dto, '/items/furious_spear', data, {
                holdings: new Holdings({ dto, isSelf: true, items: [], abilities, details: data.itemDetailMap }),
            });
        };
        const low = build({ intelligenceLevel: 49 });
        expect(low.dto.abilities[1]).toBeNull();
        expect(low.learns).toEqual([]);
        expect(low.notes.join(' ')).toContain('can be learned yet (Puncture needs Intelligence 50 (has 49))');
        // At the level, already learned, or with the level not known, it is offered as before
        expect(build({ intelligenceLevel: 50 }).dto.abilities[1].hrid).toBe('/abilities/puncture');
        const held = [{ abilityHrid: '/abilities/puncture', level: 5 }];
        expect(build({ intelligenceLevel: 49 }, held).dto.abilities[1].hrid).toBe('/abilities/puncture');
        for (const unknown of [{ intelligenceUnknown: true }, { unknownLevels: ['intelligenceLevel'] }]) {
            expect(build({ intelligenceLevel: 1, ...unknown }).dto.abilities[1].hrid).toBe('/abilities/puncture');
        }
    });

    test('equivalent tier keeps ★ for ★: a worn ★ +10 switches to the ★ bow held at +10', () => {
        const dto = slasher({ refined: true });
        const pick = weaponsForStyle(dto, gameData(), 'ranged', { match: 'equivalent', makeHoldings: self(dto) });
        expect(pick.weapons).toEqual(['/items/cursed_bow_refined']);
        const kit = buildSwitchedKit(dto, pick.weapons[0], gameData(), { holdings: self(dto)() });
        expect(kit.weapon).toMatchObject({ level: 10, held: true });
        expect(kit.buys.some((b) => b.role === 'weapon')).toBe(false);
    });

    test('two-hand to one-hand adds an off hand at the weapon level; one-hand to two-hand drops it', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/sundering_crossbow', gameData(), { holdings: self(dto)() });
        expect(kit.offHand).toEqual({ action: 'added', hrid: '/items/manticore_shield', level: 10, held: false });
        expect(kit.dto.equipment[TWO]).toBeNull();
        expect(kit.dto.equipment[OFF]).toEqual({ hrid: '/items/manticore_shield', enhancementLevel: 10 });

        const sword = {
            ...slasher(),
            equipment: {
                [MAIN]: { hrid: '/items/regal_sword', enhancementLevel: 4 },
                [OFF]: { hrid: '/items/vision_shield', enhancementLevel: 6 },
            },
        };
        const back = buildSwitchedKit(sword, '/items/cursed_bow', gameData(), { holdings: self(sword)() });
        expect(back.offHand).toEqual({ action: 'dropped', hrid: '/items/vision_shield', level: 6 });
        expect(back.dto.equipment[OFF]).toBeNull();
        expect(back.dto.equipment[MAIN]).toBeNull();
        expect(back.sells.map((s) => s.hrid).sort()).toEqual(['/items/regal_sword', '/items/vision_shield']);
    });

    test('a two-hander with no off hand to drop says none; melee to melee swaps the sub-style abilities', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/furious_spear', gameData(), { holdings: self(dto)() });
        expect(kit.offHand).toEqual({ action: 'none' });
        // No style-locked gear on a slasher going to a spear; the all-style necklace stays
        expect(kit.gear).toEqual([]);
        expect(kit.dto.equipment['/equipment_types/neck'].hrid).toBe('/items/philosophers_necklace');
        // A slash ability on a spear hits with slash stats and no weapon behind them: Cleave goes for the guide's
        // Puncture (not held: Cleave's Lv 60, one book to learn and 59000 / 500 more), Maim has no stab ability to
        // take its place
        expect(kit.dto.abilities[1]).toEqual({ hrid: '/abilities/puncture', level: 60, triggers: trig('current_mp') });
        expect(kit.dto.abilities[2]).toBeNull();
        expect(kit.learns).toEqual([
            { hrid: '/abilities/puncture', fromLevel: 0, fromXp: null, heldBooks: 0, level: 60, books: 119 },
        ]);
        // The aura and Precision are not tied to a melee sub-style
        expect(kit.dto.abilities[0].hrid).toBe('/abilities/fierce_aura');
        expect(kit.dto.drinks[0].hrid).toBe('/items/melee_coffee');
    });

    test('a Super coffee swaps for the Super of the new style, and a trigger on its buff is reset', () => {
        const dto = slasher();
        dto.drinks = [{ hrid: '/items/super_melee_coffee', triggers: null }, null, null];
        dto.abilities[3] = { hrid: '/abilities/precision', level: 30, triggers: trig('melee_coffee') };
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)() });
        expect(kit.dto.drinks[0]).toEqual({
            hrid: '/items/super_ranged_coffee',
            triggers: [{ conditionHrid: '/combat_trigger_conditions/ranged_coffee' }],
        });
        expect(kit.dto.abilities[3].triggers).toBeNull();
        expect(kit.triggerResets.map((r) => r.condition)).toEqual(['/combat_trigger_conditions/melee_coffee']);
    });

    test('two coffees of one old buff never become two of the new buff, nor sit beside a held one', () => {
        const dto = slasher();
        dto.drinks = [
            { hrid: '/items/melee_coffee', triggers: null },
            { hrid: '/items/super_melee_coffee', triggers: null },
            null,
        ];
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)() });
        expect(kit.dto.drinks.map((d) => d?.hrid ?? null)).toEqual(['/items/ranged_coffee', null, null]);
        expect(kit.drinks.map((d) => d.to)).toEqual(['/items/ranged_coffee', null]);

        const held = slasher();
        held.drinks = [
            { hrid: '/items/melee_coffee', triggers: null },
            { hrid: '/items/super_ranged_coffee', triggers: null },
            null,
        ];
        const kept = buildSwitchedKit(held, '/items/cursed_bow', gameData(), { holdings: self(held)() });
        expect(kept.dto.drinks.map((d) => d?.hrid ?? null)).toEqual([null, '/items/super_ranged_coffee', null]);
    });

    test('an all-style piece fits every family and is never sold', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)() });
        expect(kit.dto.equipment['/equipment_types/neck']).toEqual({
            hrid: '/items/philosophers_necklace',
            enhancementLevel: 5,
        });
        expect(kit.sells.some((piece) => piece.hrid === '/items/philosophers_necklace')).toBe(false);
    });

    test('no ability of the new style held: the guide ability is learned at Lv1, or the slot left empty', () => {
        const dto = { ...slasher(), magicLevel: 100 };
        const data = gameData();
        const holdings = new Holdings({ dto, isSelf: true, items: [], abilities: [] });
        const kit = buildSwitchedKit(dto, '/items/blazing_trident', data, { holdings, match: 'held' });
        // Fierce Aura reads Melee: the guide's Critical Aura, not held, is learned too
        expect(kit.learns.map((l) => [l.hrid, l.level, l.books])).toEqual([
            ['/abilities/critical_aura', 1, 1],
            ['/abilities/fireball', 1, 1],
        ]);
        expect(kit.dto.abilities[1]).toMatchObject({ hrid: '/abilities/fireball', level: 1 });
        // Maim's slot: nothing else of the style exists to put there
        expect(kit.dto.abilities[2]).toBeNull();
        expect(kit.notes.some((note) => note.includes('slot 2'))).toBe(true);
    });

    test('the same weapon, an unwearable one and a non-weapon build nothing', () => {
        const dto = slasher();
        const data = gameData();
        expect(buildSwitchedKit(dto, '/items/taurus_slasher', data, { holdings: self(dto)() }).reason).toBe(
            'same_weapon'
        );
        const no = buildSwitchedKit(dto, '/items/blazing_trident', data, { holdings: self(dto)() });
        expect(no).toMatchObject({ ok: false, reason: 'unwearable', unmet: ['Magic 95 (has 50)'] });
        expect(buildSwitchedKit(dto, '/items/kraken_tunic', data, { holdings: self(dto)() }).reason).toBe(
            'unknown_weapon'
        );
    });

    test('a party member who is not the live character holds only what they wear', () => {
        const dto = slasher({ hrid: 'player2' });
        const holdings = new Holdings({ dto, isSelf: false, items: inventory, abilities: learned });
        expect(holdings.known).toBe(false);
        expect(holdings.levels('/items/cursed_bow')).toEqual([]);
        expect(holdings.abilityLevel('/abilities/pestilent_shot')).toBe(0);
        expect(holdings.abilityLevel('/abilities/cleave')).toBe(60);
    });
});

describe('the switch cost', () => {
    test('unpriced at a level is partial and named; sales are taxed once, floored per unit', () => {
        const dto = slasher();
        const data = gameData();
        prices.buy['/items/kraken_tunic|8'] = 2e6;
        prices.buy['/items/expert_ranged_charm|0'] = 50001;
        prices.sell['/items/taurus_slasher|10'] = 10e6;
        prices.sell['/items/maelstrom_plate_body|8'] = 2e6;
        prices.sell['/items/expert_melee_charm|0'] = 25;
        prices.buy['/items/critical_aura|0'] = 1000;
        prices.buy['/items/pestilent_shot|0'] = 2000;
        prices.buy['/items/steady_shot|0'] = 10;
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', data, { holdings: self(dto)() });
        const cost = priceSwitch(kit, { gameData: data, isSelf: true, taxRate: 0.04 });
        expect(cost.unpricedBuys).toEqual(['Cursed Bow +10']);
        // Books bought on the buy side: 75, 50 and 120 of them
        expect(cost.learn).toBe(75 * 1000 + 50 * 2000 + 120 * 10);
        expect(cost.partial).toBe('atLeast');
        expect(cost.buy).toBe(2e6 + 50001);
        // 25 × 0.96 = 24
        expect(cost.sell).toBe(9.6e6 + 1.92e6 + 24);
        expect(cost.net).toBe(cost.buy + cost.learn - cost.sell);
        // What the sale covers is named, so it never reads as contradicting an unpriced piece
        expect([...cost.sold].sort()).toEqual(['Maelstrom Plate Body +8', 'Melee Charm', 'Taurus Slasher +10']);
        // Each piece's proceeds, for the one sale line above the result
        expect(cost.soldValues.reduce((sum, piece) => sum + piece.value, 0)).toBe(cost.sell);
        expect(cost.soldValues.find((piece) => piece.name === 'Melee Charm').value).toBe(24);
    });

    test('an untradable piece is kept, an unpriced sale marks the net an upper bound', () => {
        const data = gameData();
        prices.buy['/items/fireball|0'] = 1000;
        const kit = {
            buys: [],
            learns: [{ hrid: '/abilities/fireball', fromLevel: 0, level: 1, books: 1 }],
            sells: [],
        };
        kit.sells.push({ hrid: '/items/untradable_cape', level: 0 }, { hrid: '/items/taurus_slasher', level: 3 });
        const cost = priceSwitch(kit, { gameData: data, isSelf: false, taxRate: 0 });
        expect(cost.kept).toEqual(['Cape']);
        expect(cost.unpricedSells).toEqual(['Taurus Slasher +3']);
        expect(cost.learn).toBe(1000);
        expect(cost.partial).toBe('atMost');
        delete prices.buy['/items/fireball|0'];
        expect(priceSwitch(kit, { gameData: data, isSelf: false, taxRate: 0 }).unpricedBooks).toEqual([
            'Fireball book',
        ]);
    });
});

describe('ability levels follow Match', () => {
    const books = (n) => ({
        itemHrid: '/items/puncture',
        enhancementLevel: 0,
        count: n,
        itemLocationHrid: '/item_locations/inventory',
    });
    // The spear and the slasher priced, so only the book can leave the cost partial
    const priceWeapons = () => {
        prices.buy['/items/furious_spear|10'] = 8e6;
        prices.sell['/items/taurus_slasher|10'] = 9e6;
    };
    const details = gameData().itemDetailMap;
    const spear = (dto, holdings, match = 'equivalent') =>
        buildSwitchedKit(dto, '/items/furious_spear', gameData(), { holdings, match });

    test('equivalent: an ability held higher than the one it replaces keeps its level; held XP is counted', () => {
        const dto = slasher();
        const abilities = [
            { abilityHrid: '/abilities/critical_aura', level: 20 },
            { abilityHrid: '/abilities/pestilent_shot', level: 70, experience: 69500 },
            // 500 XP into Lv 10 (the floor is 9000)
            { abilityHrid: '/abilities/steady_shot', level: 10, experience: 9500 },
        ];
        const holdings = new Holdings({ dto, isSelf: true, items: [], abilities });
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings });
        expect(kit.abilities[1].to).toMatchObject({
            hrid: '/abilities/pestilent_shot',
            level: 70,
            held: true,
            books: 0,
        });
        expect(kit.learns.some((l) => l.hrid === '/abilities/pestilent_shot')).toBe(false);
        // (39000 - 9500) / 250 = 118
        expect(kit.learns.find((l) => l.hrid === '/abilities/steady_shot')).toMatchObject({ level: 40, books: 118 });
    });

    test('equivalent: books in the bag are read first; three of them take three off', () => {
        const dto = slasher();
        const kit = spear(dto, new Holdings({ dto, isSelf: true, items: [books(3)], abilities: [], details }));
        // A book is counted as a book, never as a piece to wear
        expect(new Holdings({ dto, isSelf: true, items: [books(3)], details }).levels('/items/puncture')).toEqual([]);
        expect(kit.learns).toEqual([
            { hrid: '/abilities/puncture', fromLevel: 0, fromXp: null, heldBooks: 3, level: 60, books: 116 },
        ]);
        // Someone else's bag is not known
        const other = spear(dto, new Holdings({ dto, isSelf: false, items: [books(3)], abilities: [], details }));
        expect(other.learns[0].books).toBe(119);
    });

    test('equivalent: a replaced ability with no level takes the average of the others, and says so', () => {
        const dto = slasher();
        dto.abilities[1] = { ...dto.abilities[1], level: 0 };
        const kit = spear(dto, new Holdings({ dto, isSelf: true, items: [], abilities: [] }));
        // Fierce Aura 50, Maim 40, Precision 30
        expect(kit.dto.abilities[1].level).toBe(40);
        expect(kit.notes.some((n) => n.includes('Puncture') && n.includes('average'))).toBe(true);
    });

    test('an unpriced book marks the cost "at least" and is named; a priced one costs books × the buy price', () => {
        const dto = slasher();
        const data = gameData();
        priceWeapons();
        const kit = spear(dto, new Holdings({ dto, isSelf: true, items: [], abilities: [] }));
        const unpriced = priceSwitch(kit, { gameData: data, isSelf: true, taxRate: 0.04 });
        expect(unpriced.unpricedBooks).toContain('Puncture book');
        expect(unpriced.partial).toBe('atLeast');
        expect(unpriced.learn).toBe(0);
        prices.buy['/items/puncture|0'] = 300;
        expect(priceSwitch(kit, { gameData: data, isSelf: true, taxRate: 0.04 }).learn).toBe(119 * 300);
    });

    test('no XP table in the game data: the books are not guessed, the cost is partial and named', () => {
        const dto = slasher();
        priceWeapons();
        const data = { ...gameData(), levelExperienceTable: undefined };
        const kit = buildSwitchedKit(dto, '/items/furious_spear', data, {
            holdings: new Holdings({ dto, isSelf: true, items: [], abilities: [] }),
        });
        expect(kit.learns[0]).toMatchObject({ level: 60, books: null });
        prices.buy['/items/puncture|0'] = 300;
        expect(priceSwitch(kit, { gameData: data, isSelf: true, taxRate: 0 }).unpricedBooks).toEqual(['Puncture book']);
    });

    test('held, else +0: not held is Lv1 for one book, none to buy when the bag has one', () => {
        const dto = slasher();
        const kit = spear(dto, new Holdings({ dto, isSelf: true, items: [], abilities: [] }), 'held');
        expect(kit.learns).toMatchObject([{ hrid: '/abilities/puncture', fromLevel: 0, level: 1, books: 1 }]);
        const bagged = spear(
            dto,
            new Holdings({ dto, isSelf: true, items: [books(1)], abilities: [], details }),
            'held'
        );
        expect(bagged.abilities[0].to).toMatchObject({ level: 1, held: false, heldLevel: 0, books: 0 });
    });

    test('same total cost: what the gear leaves is split evenly, each ability raised as far as its share buys', async () => {
        const dto = slasher();
        const data = gameData();
        prices.sell['/items/taurus_slasher|10'] = 10e6;
        prices.sell['/items/maelstrom_plate_body|8'] = 2e6;
        prices.sell['/items/expert_melee_charm|0'] = 1e5;
        prices.buy['/items/cursed_bow|0'] = 5e6;
        prices.buy['/items/kraken_tunic|0'] = 1e6;
        prices.buy['/items/expert_ranged_charm|0'] = 5e4;
        prices.buy['/items/critical_aura|0'] = 10000;
        prices.buy['/items/pestilent_shot|0'] = 20000;
        // Steady Shot's book is unpriced: it stays at the level held
        const out = await buildKitForMatch(dto, ['/items/cursed_bow'], data, {
            match: 'budget',
            makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: learned }),
            pricing: { gameData: data, isSelf: true, taxRate: 0.04 },
            maxLevel: 0,
        });
        // Budget 11,616,000 less 6,050,000 of gear: 5,566,000 over three abilities, 1,855,333 each. Critical Aura
        // from Lv 20: 185 books (Lv 94) fit, 188 (Lv 95) do not. Pestilent Shot from Lv 35: 92 books (Lv 81).
        expect(out.budget.abilities).toEqual([
            { hrid: '/abilities/critical_aura', level: 94, held: true, books: 185 },
            { hrid: '/abilities/pestilent_shot', level: 81, held: true, books: 92 },
            { hrid: '/abilities/steady_shot', level: 10, held: true, books: 0 },
        ]);
        expect(out.kit.dto.abilities.slice(0, 3).map((a) => a.level)).toEqual([94, 81, 10]);
        expect(out.cost.learn).toBe(185 * 10000 + 92 * 20000);
        expect(out.cost.buy + out.cost.learn).toBeLessThanOrEqual(out.budget.value);
    });
});

describe('same total cost, nothing left for abilities', () => {
    // The Steady Shot book is unpriced and Pestilent Shot has none in the bag
    const run = (sellPrice, held) => {
        const dto = slasher();
        const data = gameData();
        prices.sell['/items/taurus_slasher|10'] = sellPrice;
        prices.sell['/items/maelstrom_plate_body|8'] = 0;
        prices.sell['/items/expert_melee_charm|0'] = 0;
        prices.buy['/items/cursed_bow|0'] = 5e6;
        prices.buy['/items/kraken_tunic|0'] = 1e6;
        prices.buy['/items/expert_ranged_charm|0'] = 5e4;
        prices.buy['/items/critical_aura|0'] = 10000;
        prices.buy['/items/pestilent_shot|0'] = 20000;
        const items = Object.entries(held).map(([name, count]) => ({
            itemHrid: `/items/${name}`,
            itemLocationHrid: '/item_locations/inventory',
            count,
        }));
        return buildKitForMatch(dto, ['/items/cursed_bow'], data, {
            match: 'budget',
            makeHoldings: () =>
                new Holdings({ dto, isSelf: true, items, abilities: learned, details: data.itemDetailMap }),
            pricing: { gameData: data, isSelf: true, taxRate: 0 },
            maxLevel: 0,
        });
    };
    const levels = (out) => out.budget.abilities.map((a) => [a.hrid.split('/').pop(), a.level, a.books]);

    test.each([
        ['the gear spends the budget exactly', 6_050_000, false],
        ['the gear is over the budget but inside the tolerance', 5_800_000, false],
        ['nothing fits', 1000, true],
    ])('%s: books in the bag still raise their ability, and nothing more is bought', async (_, sell, overBudget) => {
        const none = await run(sell, {});
        expect(none.budget.overBudget).toBe(overBudget);
        const out = await run(sell, { critical_aura: 185, steady_shot: 120 });
        // 185 books take Critical Aura from Lv 20 to 94; (39000 - 9000) / 250 = 120 take Steady Shot to 40
        expect(levels(out)).toEqual([
            ['critical_aura', 94, 0],
            ['pestilent_shot', 35, 0],
            ['steady_shot', 40, 0],
        ]);
        expect(levels(none).map(([, level]) => level)).toEqual([20, 35, 10]);
        expect(out.kit.dto.abilities.slice(0, 3).map((a) => a.level)).toEqual([94, 35, 40]);
        expect(out.cost).toMatchObject({ buy: none.cost.buy, learn: 0, net: none.cost.net, unpricedBooks: [] });
    });
});

describe('same total cost', () => {
    const pricing = (data) => ({ gameData: data, isSelf: true, taxRate: 0.04 });

    test('the highest level whose buys fit the old kit sold after tax, skipping a level nothing prices', async () => {
        const dto = slasher();
        const data = gameData();
        prices.sell['/items/taurus_slasher|10'] = 10e6;
        prices.sell['/items/maelstrom_plate_body|8'] = 2e6;
        prices.sell['/items/expert_melee_charm|0'] = 1e5;
        for (const [level, bow, tunic, charm] of [
            [0, 5e6, 1e6, 5e4],
            [5, 7e6, 1.5e6, 8e4],
            [8, 9e6, 2e6, 1e5],
            [9, 30e6, 3e6, 2e5],
        ]) {
            prices.buy[`/items/cursed_bow|${level}`] = bow;
            prices.buy[`/items/kraken_tunic|${level}`] = tunic;
            prices.buy[`/items/expert_ranged_charm|${level}`] = charm;
        }
        // Level 10 is unpriced (skipped), 9 is over budget, 8 fits
        const out = await buildKitForMatch(dto, ['/items/cursed_bow'], data, {
            match: 'budget',
            makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: learned }),
            pricing: pricing(data),
            maxLevel: 10,
        });
        expect(out.budget).toMatchObject({ value: 9.6e6 + 1.92e6 + 96000, level: 8, overBudget: false });
        expect(out.kit.weapon).toMatchObject({ level: 8, held: false });
        expect(out.kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 8 });
        expect(out.kit.match).toBe('budget');
    });

    test('each weapon is budgeted from what its own kit sells: a one-hander keeps the off hand a two-hander sells', async () => {
        const dto = {
            ...slasher(),
            abilities: [],
            drinks: [],
            equipment: {
                [MAIN]: { hrid: '/items/regal_sword', enhancementLevel: 4 },
                [OFF]: { hrid: '/items/neutral_shield', enhancementLevel: 0 },
            },
        };
        const data = gameData();
        prices.sell['/items/regal_sword|4'] = 100;
        prices.sell['/items/neutral_shield|0'] = 100;
        prices.buy['/items/cursed_bow|0'] = 150;
        prices.buy['/items/sundering_crossbow|0'] = 150;
        const run = (weapons) =>
            buildKitForMatch(dto, weapons, data, {
                match: 'budget',
                makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: [] }),
                pricing: { gameData: data, isSelf: true, taxRate: 0 },
                maxLevel: 0,
            });
        // The bow sells sword and shield (200): 150 fits
        const bow = await run(['/items/cursed_bow']);
        expect(bow.budget).toMatchObject({ value: 200, overBudget: false });
        // A bow too dear to afford goes first, so the crossbow cannot borrow its probe's budget
        prices.buy['/items/cursed_bow|0'] = 1000;
        // The crossbow keeps the shield and sells only the sword (100): 150 does not, even behind the bow
        const behind = await run(['/items/cursed_bow', '/items/sundering_crossbow']);
        expect(behind.kit.weapon.hrid).toBe('/items/sundering_crossbow');
        expect(behind.budget).toMatchObject({ value: 100, overBudget: true });
        const only = await run(['/items/sundering_crossbow']);
        expect(only.budget).toMatchObject({ value: 100, overBudget: true });
    });

    test('nothing fits: the cheapest kit at +0, marked over budget', async () => {
        const dto = slasher();
        const data = gameData();
        prices.sell['/items/taurus_slasher|10'] = 1;
        prices.buy['/items/cursed_bow|0'] = 5e6;
        const out = await buildKitForMatch(dto, ['/items/cursed_bow'], data, {
            match: 'budget',
            makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: learned }),
            pricing: pricing(data),
            maxLevel: 3,
        });
        expect(out.budget.overBudget).toBe(true);
        expect(out.kit.weapon.level).toBe(0);
        expect(out.budget.unpriced).toContain('Maelstrom Plate Body +8');
    });
});

describe('running the kits', () => {
    test('party of 3, switch on slot 2: only that player changes, one seed, at least 100 hours', async () => {
        const party = [slasher({ hrid: 'player1' }), slasher({ hrid: 'player2' }), slasher({ hrid: 'player3' })];
        const data = gameData();
        const holdings = new Holdings({ dto: party[1], isSelf: false });
        const kit = buildSwitchedKit(party[1], '/items/cursed_bow', data, { holdings });
        const calls = [];
        const runSim = vi.fn(async (params, _progress, options) => {
            calls.push({ params, options });
            return { tag: params.playerDTOs[1].equipment[TWO].hrid };
        });
        const out = await runSwitchSims({
            gameData: data,
            playerDTOs: party,
            playerHrid: 'player2',
            kits: [
                { key: 'current', dto: party[1] },
                { key: 'switched', dto: kit.dto },
            ],
            zoneHrid: '/actions/combat/x',
            difficultyTier: 0,
            hours: 10,
            communityBuffs: {},
            concurrency: 2,
            workersPerRun: 2,
            runSim,
            measure: (result, _data, playerHrid, hours) => ({ tag: result.tag, playerHrid, hours }),
        });
        expect(out.stopped).toBe(false);
        expect(out.hours).toBe(MIN_SWITCH_HOURS);
        expect(out.metrics.get('switched')).toEqual({ tag: '/items/cursed_bow', playerHrid: 'player2', hours: 100 });
        expect(out.metrics.get('current').tag).toBe('/items/taurus_slasher');
        expect(new Set(calls.map((c) => c.params.seed)).size).toBe(1);
        expect(calls.every((c) => c.options.workers === 2 && c.options.preempt === false)).toBe(true);
        for (const call of calls) {
            expect(call.params.playerDTOs[0]).toBe(party[0]);
            expect(call.params.playerDTOs[2]).toBe(party[2]);
            expect(call.params.hours).toBe(100);
        }
    });

    test('a stopped ranking keeps what finished and starts nothing more', async () => {
        const controller = new AbortController();
        const dto = slasher();
        const runSim = vi.fn(async () => {
            controller.abort();
            return {};
        });
        const out = await runSwitchSims({
            gameData: gameData(),
            playerDTOs: [dto],
            playerHrid: 'player1',
            kits: [
                { key: 'a', dto },
                { key: 'b', dto },
                { key: 'c', dto },
            ],
            zoneHrid: 'z',
            difficultyTier: 0,
            hours: 200,
            communityBuffs: {},
            signal: controller.signal,
            runSim,
            measure: () => ({}),
        });
        expect(out.stopped).toBe(true);
        expect(runSim).toHaveBeenCalledTimes(1);
        expect(out.metrics.size).toBe(0);
    });

    test('a run rejected by the stop is a stop, not an error', async () => {
        const controller = new AbortController();
        const dto = slasher();
        const runSim = vi.fn(async () => {
            controller.abort();
            throw new Error('Simulation canceled.');
        });
        const out = await runSwitchSims({
            gameData: gameData(),
            playerDTOs: [dto],
            playerHrid: 'player1',
            kits: [{ key: 'a', dto }],
            zoneHrid: 'z',
            difficultyTier: 0,
            hours: 100,
            communityBuffs: {},
            signal: controller.signal,
            runSim,
            measure: () => ({}),
        });
        expect(out.stopped).toBe(true);
    });
});

describe('all zones: each kit up every zone while it pays', () => {
    const zones = [
        { zoneHrid: '/actions/combat/z1', maxTier: 2 },
        { zoneHrid: '/actions/combat/z2', maxTier: 1 },
    ];
    // Each tier pays more, but the current kit earns less of both at z1 T1 and dies now and then at z2
    const figuresFor = (kit, zone, tier) => ({
        deathsPerHour: kit === 'current' && zone.endsWith('z2') ? 0.5 : 0,
        encountersPerHour: 10,
        profitPerHour:
            (zone.endsWith('z2') ? 100 : 10) *
            (kit === 'current' && zone.endsWith('z1') ? 3 - tier : tier + 1) *
            (kit === 'switched' ? 2 : 1),
        xpPerHour: zone.endsWith('z1') ? 1000 * (kit === 'current' ? 3 - tier : tier + 1) : 1,
        dps: 1,
    });
    const base = (runSim, extra = {}) => ({
        gameData: gameData(),
        playerDTOs: [slasher({ hrid: 'player1' })],
        playerHrid: 'player1',
        kits: [
            { key: 'current', dto: slasher({ hrid: 'player1' }) },
            { key: 'switched', dto: { ...slasher({ hrid: 'player1' }), tag: 'switched' } },
        ],
        zones,
        hours: 10,
        runSim,
        measure: (result) => figuresFor(result.kit, result.zone, result.tier),
        ...extra,
    });
    const sim = (calls) =>
        vi.fn(async (params) => {
            calls.push(params);
            const kit = params.playerDTOs[0].tag ? 'switched' : 'current';
            return { kit, zone: params.zoneHrid, tier: params.difficultyTier };
        });

    test('climbs each zone until both figures fall, deaths or not, one seed per zone tier across kits, at least 100 hours', async () => {
        const calls = [];
        const done = [];
        const progress = [];
        const out = await runZoneSweep(
            base(sim(calls), {
                concurrency: 2,
                onKitDone: (key, figures) => done.push([key, figures.length]),
                onProgress: (p) => progress.push(p.chainsDone),
            })
        );
        const ran = (kit) =>
            calls
                .filter((c) => (c.playerDTOs[0].tag ? 'switched' : 'current') === kit)
                .map((c) => `${c.zoneHrid.slice(-2)}T${c.difficultyTier}`)
                .sort();
        expect(ran('current')).toEqual(['z1T0', 'z1T1', 'z2T0', 'z2T1']);
        expect(ran('switched')).toEqual(['z1T0', 'z1T1', 'z1T2', 'z2T0', 'z2T1']);
        expect(sweepRunCeiling(zones, 2)).toBe(10);
        expect(out.runs).toBe(9);
        const seedOf = (kit, zone, tier) =>
            calls.find(
                (c) =>
                    Boolean(c.playerDTOs[0].tag) === (kit === 'switched') &&
                    c.zoneHrid.endsWith(zone) &&
                    c.difficultyTier === tier
            ).seed;
        expect(seedOf('current', 'z1', 0)).toBe(seedOf('switched', 'z1', 0));
        expect(seedOf('current', 'z2', 1)).toBe(seedOf('switched', 'z2', 1));
        expect(seedOf('switched', 'z1', 0)).not.toBe(seedOf('switched', 'z1', 1));
        expect(calls.every((c) => c.hours === 100)).toBe(true);
        expect(done.map(([key]) => key).sort()).toEqual(['current', 'switched']);
        expect(progress.at(-1)).toBe(4);
        expect(out.stopped).toBe(false);
    });

    test('a tier that kills the kit now and then can be its best zone', async () => {
        const out = await runZoneSweep(base(sim([])));
        const current = out.figures.get('current');
        expect(bestZone(current, 'profit')).toMatchObject({
            zoneHrid: '/actions/combat/z2',
            tier: 1,
            metrics: { deathsPerHour: 0.5 },
        });
        expect(bestZone(current, 'xp')).toMatchObject({ zoneHrid: '/actions/combat/z1', tier: 0 });
        expect(bestZone(out.figures.get('switched'), 'xp')).toMatchObject({ tier: 2 });
    });

    test('Stop mid-sweep keeps what finished and starts nothing new', async () => {
        const controller = new AbortController();
        const calls = [];
        const runSim = vi.fn(async (params) => {
            calls.push(params);
            if (calls.length === 3) controller.abort();
            return { kit: params.playerDTOs[0].tag ? 'switched' : 'current', zone: params.zoneHrid, tier: 0 };
        });
        const out = await runZoneSweep(base(runSim, { signal: controller.signal }));
        expect(out.stopped).toBe(true);
        expect(calls).toHaveLength(3);
        expect(out.runs).toBe(2);
    });

    test("the caller's seed: every zone tier derived from it, so two Match modes fight the same luck", async () => {
        const first = [];
        const second = [];
        await runZoneSweep(base(sim(first), { seed: 12345 }));
        await runZoneSweep(base(sim(second), { seed: 12345 }));
        const seeds = (calls) => calls.map((c) => `${c.zoneHrid}T${c.difficultyTier}:${c.seed}`).sort();
        expect(seeds(second)).toEqual(seeds(first));
        const one = [];
        await runSwitchSims({
            gameData: gameData(),
            playerDTOs: [slasher({ hrid: 'player1' })],
            playerHrid: 'player1',
            kits: [{ key: 'current', dto: slasher({ hrid: 'player1' }) }],
            zoneHrid: '/actions/combat/x',
            difficultyTier: 0,
            hours: 10,
            seed: 777,
            runSim: async (params) => one.push(params.seed),
            measure: () => ({}),
        });
        expect(one).toEqual([777]);
    });

    test('a zone tier keeps the figures computeMetrics gives its own result, per hour over the hours run', async () => {
        const measured = [];
        const out = await runZoneSweep(
            base(sim([]), {
                measure: (result, _data, playerHrid, hours) => {
                    const metrics = { profitPerHour: result.tier + 1, deathsPerHour: 0, encountersPerHour: 1 };
                    measured.push({ result, playerHrid, hours, metrics });
                    return metrics;
                },
            })
        );
        expect(measured.every((m) => m.hours === 100 && m.playerHrid === 'player1')).toBe(true);
        for (const figure of out.figures.get('current')) {
            const own = measured.find(
                (m) => m.result.kit === 'current' && m.result.zone === figure.zoneHrid && m.result.tier === figure.tier
            );
            expect(figure.metrics).toBe(own.metrics);
        }
    });

    test('a failed run fails the sweep', async () => {
        const runSim = vi.fn(async () => {
            throw new Error('worker died');
        });
        await expect(runZoneSweep(base(runSim, { concurrency: 2 }))).rejects.toThrow('worker died');
    });
});
