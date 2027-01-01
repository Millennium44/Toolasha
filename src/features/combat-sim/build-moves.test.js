/**
 * The best-build search's move list and whole-build cost. Every price, item and ability here is made up; the
 * shapes (equipment keyed by full slot hrid, `characterItems` rows, ability and consumable DTOs) are the game's.
 */

import { describe, test, expect, vi, beforeEach, it } from 'vitest';

const world = vi.hoisted(() => ({
    inventory: [],
    abilities: [],
    ironCow: false,
    /** `hrid@level` → ask */
    asks: {},
    estimatedAsks: {},
    custom: {},
    /** hrid → running unit price */
    unit: {},
    books: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => world.inventory,
        getSkills: () => [],
        getCurrentCharacterId: () => 1,
        getGuildBuildingLevel: () => 0,
        getInitClientData: () => ({ itemDetailMap: {} }),
        get characterData() {
            return { characterAbilities: world.abilities };
        },
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => 'ask',
    getItemPrices: (hrid, level = 0) => {
        const ask = world.asks[`${hrid}@${level}`];
        const estimated = world.estimatedAsks[`${hrid}@${level}`];
        if (ask === undefined && estimated === undefined) return null;
        return { ask: ask ?? estimated, bid: null, askEstimated: ask === undefined };
    },
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    outputTaxRate: () => 0.04,
    resolveItemPrice: (hrid) => ({ price: world.unit[hrid] ?? null, custom: false, partial: false }),
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: (hrid, level) => world.custom[`${hrid}@${level}`] ?? null,
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    cannotBuy: () => world.ironCow || world.ironCowMode === true,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({ reservedElsewhere: () => 0 }));
vi.mock('../../utils/ability-cost-calculator.js', () => ({
    heldBookCount: () => 0,
    explainAbilityLevelUpCost: (hrid) => ({
        bookHrid: hrid,
        bookName: hrid,
        books: 1,
        bookPrice: world.books[hrid] ?? null,
        total: world.books[hrid] ?? null,
    }),
}));

const { buildMoves, foodCapacity } = await import('./build-moves.js');

const slot = (name) => `/equipment_types/${name}`;
const item = (name) => `/items/${name}`;

function gear(name, type, itemLevel, combatStats, extra = {}) {
    return [
        item(name),
        {
            name,
            itemLevel,
            isTradable: true,
            categoryHrid: '/item_categories/equipment',
            equipmentDetail: {
                type: slot(type),
                levelRequirements: [],
                combatStats,
                // A tenth of each base stat a level, as real gear gains with enhancing
                combatEnhancementBonuses: Object.fromEntries(
                    Object.entries(combatStats).map(([stat, value]) => [stat, value / 10])
                ),
                ...extra,
            },
        },
    ];
}

/** Untradable gear omits `isTradable` in the game data */
function untradable([hrid, detail]) {
    const { isTradable: _isTradable, ...rest } = detail;
    return [hrid, rest];
}

function food(name, restore) {
    return [
        item(name),
        {
            name,
            itemLevel: 1,
            isTradable: true,
            categoryHrid: '/item_categories/food',
            consumableDetail: {
                ...restore,
                usableInActionTypeMap: { '/action_types/combat': true },
                defaultCombatTriggers: [
                    {
                        dependencyHrid: '/combat_trigger_dependencies/self',
                        conditionHrid: '/combat_trigger_conditions/missing_hp',
                        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                        value: 100,
                    },
                ],
            },
        },
    ];
}

function coffee(name, family, buffType) {
    return [
        item(name),
        {
            name,
            itemLevel: 1,
            isTradable: true,
            categoryHrid: '/item_categories/drink',
            consumableDetail: {
                usableInActionTypeMap: { '/action_types/combat': true },
                buffs: [{ uniqueHrid: `/buff_uniques/${family}`, typeHrid: buffType }],
                defaultCombatTriggers: [],
            },
        },
    ];
}

function ability(name, { special = false, cooldown = 10e9 } = {}) {
    return [
        `/abilities/${name}`,
        {
            name,
            isSpecialAbility: special,
            cooldownDuration: cooldown,
            manaCost: 10,
            abilityEffects: [{ combatStyleHrid: '/combat_styles/smash' }],
            defaultCombatTriggers: [],
        },
    ];
}

const gameData = {
    actionDetailMap: {
        // The crafting chain the advisor walks for armor and jewelry
        '/actions/crafting/ring_b': {
            upgradeItemHrid: '/items/ring_a',
            outputItems: [{ itemHrid: '/items/ring_b', count: 1 }],
            inputItems: [],
        },
    },
    itemDetailMap: Object.fromEntries([
        gear('mace', 'main_hand', 20, { smashDamage: 1 }),
        gear('big_mace', 'main_hand', 40, { smashDamage: 2 }),
        gear('spear', 'main_hand', 40, { stabDamage: 2 }),
        gear('maul', 'two_hand', 40, { smashDamage: 3 }),
        gear('shield', 'off_hand', 20, { armor: 1 }),
        gear('ring_a', 'ring', 20, { armor: 1 }),
        gear('ring_b', 'ring', 30, { armor: 2 }),
        gear('earring', 'earrings', 30, { armor: 2 }),
        gear('band', 'ring', 30, { armor: 2 }),
        gear('haste_band', 'ring', 30, { armor: 2, attackSpeed: 0.1 }),
        gear('mace_refined', 'main_hand', 20, { smashDamage: 1.5 }),
        gear('big_mace_refined', 'main_hand', 40, { smashDamage: 3 }),
        gear('crown', 'head', 90, { armor: 9 }, { levelRequirements: [{ skillHrid: '/skills/defense', level: 90 }] }),
        gear('small_pouch', 'pouch', 1, { maxHitpoints: 1, foodSlots: 1 }),
        gear('big_pouch', 'pouch', 30, { maxHitpoints: 1, foodSlots: 2, drinkSlots: 2 }),
        gear('gloves', 'hands', 20, { armor: 1 }),
        gear('belt', 'belt', 20, { talismanSlots: 1 }),
        gear('other_belt', 'belt', 20, { talismanSlots: 2 }),
        untradable(gear('cape', 'back', 20, { armor: 1 })),
        food('donut', { hitpointRestore: 40 }),
        food('big_donut', { hitpointRestore: 80 }),
        food('cake', { hitpointRestore: 100, recoveryDuration: 30_000_000_000 }),
        food('big_cake', { hitpointRestore: 200, recoveryDuration: 30_000_000_000 }),
        food('gummy', { manapointRestore: 40 }),
        coffee('power_coffee', 'power', '/buff_types/melee_level'),
        coffee('super_power_coffee', 'power', '/buff_types/melee_level'),
        coffee('stamina_coffee', 'stamina', '/buff_types/stamina_level'),
    ]),
    abilityDetailMap: Object.fromEntries([
        ability('thump'),
        ability('bonk'),
        ability('jab', { cooldown: 0 }),
        ability('war_cry', { special: true }),
    ]),
    enhancementLevelTotalBonusMultiplierTable: [0, 1, 2.1, 3.3, 4.6, 6, 7.5, 9.1, 10.8, 12.6, 14.5],
    abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
    levelExperienceTable: [0, 0, 100, 200],
};

const worn = (name, level = 0) => ({ hrid: item(name), enhancementLevel: level });
const row = (name, level = 0, count = 1, location = '/item_locations/inventory') => ({
    itemHrid: item(name),
    itemLocationHrid: location,
    enhancementLevel: level,
    count,
});
const abilityDTO = (name, level = 5, triggers = null) => ({ hrid: `/abilities/${name}`, level, triggers });

/** One ability, two foods, a one-drink pouch */
function makeBase(overrides = {}) {
    return {
        hrid: 'player1',
        staminaLevel: 30,
        intelligenceLevel: 30,
        attackLevel: 30,
        meleeLevel: 30,
        defenseLevel: 30,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {
            [slot('main_hand')]: worn('mace', 3),
            [slot('ring')]: worn('ring_a'),
            [slot('pouch')]: worn('small_pouch'),
        },
        food: [{ hrid: item('donut'), triggers: null }, { hrid: item('gummy'), triggers: null }, null],
        drinks: [null, null, null],
        abilities: [null, abilityDTO('thump'), null, null, null],
        houseRooms: {},
        talismans: [],
        ...overrides,
    };
}

const WORN_ROWS = [
    row('mace', 3, 1, '/item_locations/main_hand'),
    row('ring_a', 0, 1, '/item_locations/ring'),
    row('small_pouch', 0, 1, '/item_locations/pouch'),
];

beforeEach(() => {
    world.inventory = [...WORN_ROWS];
    world.abilities = [{ abilityHrid: '/abilities/thump', level: 5, experience: 0 }];
    world.ironCow = false;
    world.asks = {};
    world.estimatedAsks = {};
    world.custom = {};
    world.unit = {};
    world.books = {};
});

const run = (params = {}) => buildMoves({ base: makeBase(), gameData, ...params });
const names = (built) => built.moves.map((move) => move.name);
const move = (built, name) => {
    const found = built.moves.find((entry) => entry.name === name);
    expect(found, `${name} in ${names(built).join(', ')}`).toBeDefined();
    return found;
};
/** Apply a move to a copy of a build; null when it refuses, after checking it left the copy alone */
const applied = (built, name, build = makeBase()) => {
    const copy = structuredClone(build);
    const before = structuredClone(copy);
    if (move(built, name).apply(copy)) return copy;
    expect(copy).toEqual(before);
    return null;
};
/** Every build one move away */
const neighbors = (built) =>
    built.moves.flatMap((entry) => {
        const copy = makeBase();
        return entry.apply(copy) ? [copy] : [];
    });

describe('owned mode', () => {
    test('nothing owned and nothing learned: no gear, ability or coffee, and nothing costs anything', () => {
        world.inventory = [];
        world.abilities = [];
        const built = run({ isSelf: true });
        expect(names(built).filter((n) => /^(ring|hands|main_hand|pouch|drink)|=ring_b/.test(n))).toEqual([
            'main_hand=worn',
            'ring=worn',
            'pouch=worn',
        ]);
        for (const build of neighbors(built)) expect(built.costOf(build)).toBe(0);
    });

    test('a market listing is never used, and an unheld piece is not offered', () => {
        world.asks = { [`${item('ring_b')}@0`]: 5 };
        const built = run({ budget: 1000 });
        expect(names(built)).not.toContain('ring=ring_b+0');
        const build = makeBase();
        build.equipment[slot('ring')] = worn('ring_b');
        expect(built.costOf(build)).toBe(Infinity);
        expect(built.costOf(build) <= 1e12).toBe(false);
    });

    test('two copies of one item at different levels are two moves, each free at its own level only', () => {
        world.inventory.push(row('ring_b', 0), row('ring_b', 4));
        const built = run();
        const low = applied(built, 'ring=ring_b+0');
        const high = applied(built, 'ring=ring_b+4');
        expect(built.costOf(low)).toBe(0);
        expect(built.costOf(high)).toBe(0);
        high.equipment[slot('ring')] = worn('ring_b', 2);
        expect(built.costOf(high)).toBe(Infinity);
    });

    test('a copy another loadout wears is not free; a second copy is', () => {
        world.inventory.push(row('ring_b', 2));
        const other = { loadoutName: 'Other', loadoutId: 7, dto: { equipment: { [slot('ring')]: worn('ring_b', 2) } } };
        expect(names(run({ otherLoadouts: [other] }))).not.toContain('ring=ring_b+2');
        world.inventory.push(row('ring_b', 2));
        expect(names(run({ otherLoadouts: [other] }))).toContain('ring=ring_b+2');
    });

    test('a stack of three with one claimed leaves copies free; a claimed only copy is bought at ask', () => {
        const other = { loadoutName: 'Other', loadoutId: 7, dto: { equipment: { [slot('ring')]: worn('ring_b', 2) } } };
        world.asks = { [`${item('ring_b')}@2`]: 80 };
        const build = makeBase();
        build.equipment[slot('ring')] = worn('ring_b', 2);
        const params = { otherLoadouts: [other], mode: 'budget', budget: 500 };
        world.inventory = [row('ring_b', 2, 3)];
        expect(run(params).costOf(build)).toBe(0);
        world.inventory = [row('ring_b', 2)];
        expect(run(params).costOf(build)).toBe(80);
        expect(run({ otherLoadouts: [other] }).costOf(build)).toBe(Infinity);
    });

    test('a house room, shrine or talisman the start does not have is never free', () => {
        const base = makeBase({ houseRooms: { '/house_rooms/gym': 2 } });
        for (const mode of ['owned', 'budget']) {
            const built = run({ base, mode, budget: 1000 });
            expect(built.costOf(structuredClone(base))).toBe(0);
            for (const change of [
                { houseRooms: { '/house_rooms/gym': 3 } },
                { guildShrines: { '/guild_shrines/force': 1 } },
                { talismans: [{ slotIndex: 1, modifiers: [] }] },
                { attackLevel: 31 },
            ]) {
                const build = { ...structuredClone(base), ...change };
                expect(built.costOf(build)).toBe(Infinity);
                expect(built.explainCost(build).unpriced).toEqual(Object.keys(change));
            }
        }
    });

    test('gloves and weapons are different keys', () => {
        world.inventory.push(row('gloves'), row('maul'));
        const built = run();
        expect(move(built, 'hands=gloves+0').key).not.toBe(move(built, 'two_hand=maul+0').key);
    });

    test('a marketplace listing of your own is not a held copy', () => {
        world.inventory.push(row('ring_b', 0, 1, '/item_locations/marketplace'));
        expect(names(run())).not.toContain('ring=ring_b+0');
    });

    test('level requirements, the weapon line and self ownership hold', () => {
        world.inventory.push(row('crown'), row('spear'), row('big_mace'), row('ring_b'));
        const built = run();
        expect(names(built)).toContain('main_hand=big_mace+0');
        expect(names(built).some((n) => /crown|spear/.test(n))).toBe(false);
        expect(names(run({ isSelf: false })).some((n) => /big_mace|ring_b/.test(n))).toBe(false);
    });

    test('an owned two-hander clears both hands, and an off hand does not go beside it', () => {
        world.inventory.push(row('maul'), row('shield'));
        const built = run();
        const two = applied(built, 'two_hand=maul+0');
        expect(two.equipment[slot('two_hand')]).toEqual(worn('maul'));
        expect(two.equipment[slot('main_hand')]).toBeUndefined();
        expect(applied(built, 'off_hand=shield+0', two)).toBeNull();
        expect(move(built, 'off_hand=shield+0').key).toBe(move(built, 'two_hand=maul+0').key);
        expect(applied(built, 'main_hand=worn', two).equipment[slot('two_hand')]).toBeUndefined();
    });

    test('from a two-hander, one-handers come as a pair, each piece owned', () => {
        world.inventory = [row('maul', 0, 1, '/item_locations/two_hand'), row('big_mace', 2), row('shield', 1)];
        const base = makeBase({ equipment: { [slot('two_hand')]: worn('maul') } });
        const built = run({ base });
        const pair = 'main_hand=big_mace+2&off_hand=shield+1';
        const after = applied(built, pair, base);
        expect(after.equipment).toEqual({
            [slot('main_hand')]: worn('big_mace', 2),
            [slot('off_hand')]: worn('shield', 1),
        });
        expect(built.costOf(after)).toBe(0);
        expect(names(built)).not.toContain('off_hand=shield+1');
    });

    test('a bought pair is measured against the two-hander level, not an empty hand', () => {
        world.inventory = [row('maul', 5, 1, '/item_locations/two_hand')];
        world.asks = {
            [`${item('big_mace')}@0`]: 10,
            [`${item('big_mace')}@5`]: 20,
            [`${item('big_mace')}@6`]: 30,
            [`${item('shield')}@5`]: 4,
        };
        const base = makeBase({ equipment: { [slot('two_hand')]: worn('maul', 5) } });
        const built = run({ base, mode: 'budget', budget: 1000 });
        expect(names(built).filter((n) => n.includes('&'))).toEqual([
            'main_hand=big_mace+5&off_hand=shield+5',
            'main_hand=big_mace+6&off_hand=shield+5',
        ]);
    });

    test('going back to the worn off hand keeps a new main hand', () => {
        world.inventory.push(row('shield', 0, 1, '/item_locations/off_hand'), row('shield', 2), row('big_mace'));
        const base = makeBase();
        base.equipment[slot('off_hand')] = worn('shield');
        const built = run({ base });
        const build = applied(built, 'main_hand=big_mace+0', base);
        move(built, 'off_hand=shield+2').apply(build);
        expect(applied(built, 'off_hand=worn', build).equipment[slot('main_hand')]).toEqual(worn('big_mace'));
    });

    test('a piece put into an empty slot can be taken out again', () => {
        world.inventory.push(row('earring'));
        const built = run();
        const with_ = applied(built, 'earrings=earring+0');
        expect(applied(built, 'earrings=none', with_).equipment[slot('earrings')]).toBeUndefined();
        expect(applied(built, 'earrings=none')).toBeNull();
        const second = applied(built, 'food_2_threshold_x0.5');
        expect(second).toBeNull();
    });

    test('a coffee added to an empty slot can be taken off again', () => {
        world.inventory.push(row('power_coffee'));
        const built = run();
        const with_ = applied(built, 'drink_0=power_coffee');
        expect(applied(built, 'drink_0=none', with_).drinks[0]).toBeNull();
    });
});

describe('budget mode', () => {
    test('buys at a listed level only, both sides of the worn level, and prices the whole build', () => {
        world.asks = {
            [`${item('ring_b')}@0`]: 100,
            [`${item('ring_b')}@5`]: 300,
            [`${item('ring_b')}@7`]: 400,
            [`${item('big_mace')}@5`]: 1000,
        };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(names(built).filter((n) => n.startsWith('ring=ring_b'))).toEqual(['ring=ring_b+0', 'ring=ring_b+5']);
        const build = applied(built, 'ring=ring_b+5');
        move(built, 'main_hand=big_mace+5').apply(build);
        expect(built.costOf(build)).toBe(1300);
        expect(built.explainCost(build).lines).toHaveLength(2);
        move(built, 'ring=worn').apply(build);
        expect(built.costOf(build)).toBe(1000);
    });

    test('an estimated ask, an untradable piece and an unlisted level are unknown, never 0', () => {
        world.estimatedAsks = { [`${item('ring_b')}@0`]: 100 };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(names(built)).not.toContain('ring=ring_b+0');
        const build = makeBase();
        build.equipment[slot('ring')] = worn('ring_b');
        expect(built.explainCost(build)).toMatchObject({
            known: false,
            coins: null,
            unpriced: [`${item('ring_b')}@0`],
        });
        expect(built.costOf(build)).toBe(Infinity);
    });

    test('any wearable item of a slot is bought, worn or empty, with no recipe naming it', () => {
        world.asks = {
            [`${item('earring')}@0`]: 1,
            [`${item('shield')}@0`]: 1,
            [`${item('spear')}@0`]: 1,
            [`${item('crown')}@0`]: 1,
        };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(names(built)).toEqual(expect.arrayContaining(['earrings=earring+0', 'off_hand=shield+0']));
        // Another weapon line, and a piece above the character's level, stay out
        expect(names(built).some((n) => /spear|crown/.test(n))).toBe(false);
    });

    test('a purchase with no better stat than a cheaper piece is dropped; a held one never is', () => {
        world.asks = { [`${item('ring_a')}@5`]: 50, [`${item('ring_b')}@0`]: 100, [`${item('band')}@0`]: 200 };
        const built = run({ mode: 'budget', budget: 5000 });
        // band has ring_b's armor and costs more
        expect(built.dropped).toEqual(['ring=band+0']);
        expect(names(built)).toEqual(expect.arrayContaining(['ring=ring_a+5', 'ring=ring_b+0']));
        world.inventory.push(row('band'));
        expect(names(run({ mode: 'budget', budget: 5000 }))).toContain('ring=band+0');
    });

    test('a stat that is not simply better keeps both pieces', () => {
        world.asks = { [`${item('ring_b')}@0`]: 100, [`${item('haste_band')}@0`]: 200 };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(built.dropped).toEqual([]);
        expect(names(built)).toContain('ring=haste_band+0');
    });

    test('a ★ of another weapon is not bought for a plain one', () => {
        world.asks = { [`${item('big_mace_refined')}@0`]: 1, [`${item('mace_refined')}@3`]: 1 };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(names(built)).toContain('main_hand=mace_refined+3');
        expect(names(built).some((n) => n.includes('big_mace_refined'))).toBe(false);
    });

    test('untradable gear is never bought, whatever is quoted', () => {
        world.inventory.push(row('cape', 0));
        world.asks = { [`${item('cape')}@5`]: 5 };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(names(built)).not.toContain('back=cape+5');
        const build = makeBase();
        build.equipment[slot('back')] = worn('cape', 5);
        expect(built.costOf(build)).toBe(Infinity);
    });

    test('a custom price replaces the figure of a listed level', () => {
        world.asks = { [`${item('ring_b')}@0`]: 100 };
        world.custom = { [`${item('ring_b')}@0`]: 70 };
        const built = run({ mode: 'budget', budget: 5000 });
        expect(built.costOf(applied(built, 'ring=ring_b+0'))).toBe(70);
    });

    test('a budget smaller than every purchase, a zero budget and an Iron Cow buy nothing', () => {
        world.asks = { [`${item('ring_b')}@0`]: 100 };
        for (const params of [{ budget: 99 }, { budget: 0 }]) {
            expect(names(run({ mode: 'budget', ...params }))).not.toContain('ring=ring_b+0');
        }
        world.ironCow = true;
        expect(names(run({ mode: 'budget', budget: 5000 }))).not.toContain('ring=ring_b+0');
    });

    it.each([
        ['a real Iron Cow', { ironCow: true }, false],
        ['Iron Cow Mode', { ironCowMode: true }, false],
        ['neither', {}, true],
    ])('%s: a budget search buys', (_name, flags, buys) => {
        world.asks = { [`${item('ring_b')}@0`]: 100 };
        Object.assign(world, { ironCowMode: false }, flags);
        expect(names(run({ mode: 'budget', budget: 5000 })).includes('ring=ring_b+0')).toBe(buys);
        world.ironCowMode = false;
    });

    test('an owned copy is spent once: the worn one does not pay for a second slot', () => {
        world.inventory = [row('ring_b', 0)];
        world.asks = { [`${item('ring_b')}@0`]: 100 };
        const built = run({ mode: 'budget', budget: 5000 });
        const build = makeBase();
        build.equipment[slot('ring')] = worn('ring_b');
        expect(built.costOf(build)).toBe(0);
        // Not a shape the game has two of; the ledger still counts it twice
        build.equipment[slot('earrings')] = worn('ring_b');
        expect(built.costOf(build)).toBe(100);
    });

    test('an unowned ability costs its books, and one with no book price is not offered', () => {
        const none = run({ mode: 'budget', budget: 5000 });
        expect(names(none)).not.toContain('ability_1=bonk');
        world.asks[`${item('bonk')}@0`] = 250;
        const built = run({ mode: 'budget', budget: 5000 });
        const build = applied(built, 'ability_1=bonk');
        expect(build.abilities[1]).toEqual(abilityDTO('bonk', 5));
        expect(built.costOf(build)).toBe(250);
        expect(names(run({ mode: 'owned' }))).not.toContain('ability_1=bonk');
    });
});

describe('abilities', () => {
    beforeEach(() => {
        world.abilities = ['thump', 'bonk', 'jab', 'war_cry'].map((name) => ({
            abilityHrid: `/abilities/${name}`,
            level: 3,
            experience: 0,
        }));
    });

    test('owned ones go to open slots at their own level; a special only to slot 0', () => {
        const built = run();
        expect(applied(built, 'ability_2=bonk').abilities[2]).toEqual(abilityDTO('bonk', 3));
        expect(names(built)).toContain('ability_0=war_cry');
        expect(names(built)).not.toContain('ability_1=war_cry');
        expect(names(built)).not.toContain('ability_0=bonk');
        // Slot 3 opens at Intelligence 50
        expect(names(built).some((n) => n.startsWith('ability_3='))).toBe(false);
    });

    test('an ability already on the bar is not put in a second slot', () => {
        const built = run();
        const first = applied(built, 'ability_1=bonk');
        expect(applied(built, 'ability_2=bonk', first)).toBeNull();
    });

    test('going back restores the start entry with its triggers', () => {
        const triggers = [{ conditionHrid: '/combat_trigger_conditions/x', value: 1 }];
        const base = makeBase({ abilities: [null, abilityDTO('thump', 5, triggers), null, null, null] });
        const built = run({ base });
        const swapped = applied(built, 'ability_1=bonk', base);
        expect(applied(built, 'ability_1=worn', swapped).abilities[1]).toEqual(abilityDTO('thump', 5, triggers));
    });

    test('order swaps neighbors and never puts an always-ready ability ahead', () => {
        const built = run();
        const two = applied(built, 'ability_2=bonk');
        expect(
            applied(built, 'order_1<>2', two)
                .abilities.slice(1, 3)
                .map((a) => a.hrid)
        ).toEqual(['/abilities/bonk', '/abilities/thump']);
        expect(applied(built, 'order_1<>2', applied(built, 'ability_2=jab'))).toBeNull();
        expect(applied(built, 'order_1<>2')).toBeNull();
    });

    test('no move changes a skill level, a house room or a talisman', () => {
        world.inventory.push(row('ring_b'), row('cake'), row('power_coffee'), row('other_belt'));
        world.asks = { [`${item('other_belt')}@0`]: 1 };
        const base = makeBase({ houseRooms: { '/house_rooms/dojo': 2 }, talismans: [{ hrid: '/items/x' }] });
        base.equipment[slot('belt')] = worn('belt');
        const built = run({ base, mode: 'budget', budget: 1e9 });
        const untouched = ({ equipment, food: _f, drinks: _d, abilities: _a, ...rest }) => ({
            ...rest,
            belt: equipment[slot('belt')],
        });
        expect(names(built).filter((n) => n.startsWith('belt'))).toEqual([]);
        for (const entry of built.moves) {
            const copy = structuredClone(base);
            entry.apply(copy);
            expect(untouched(copy)).toEqual(untouched(base));
        }
    });
});

describe('food and coffee', () => {
    test('a small pouch holds two foods and one drink; no pouch one of each', () => {
        world.inventory.push(row('cake', 0, 3), row('power_coffee', 0, 1), row('big_pouch'));
        const built = run();
        expect(foodCapacity(makeBase(), gameData)).toBe(2);
        expect(foodCapacity(makeBase({ equipment: {} }), gameData)).toBe(1);
        expect(applied(built, 'food_1=cake').food[1].hrid).toBe(item('cake'));
        expect(applied(built, 'food_2=cake')).toBeNull();
        expect(applied(built, 'drink_1=power_coffee')).toBeNull();
        const pouch = makeBase({ food: [{ hrid: item('donut'), triggers: null }, null, null] });
        move(built, 'pouch=big_pouch+0').apply(pouch);
        // Slot 1 is filled before slot 2
        expect(applied(built, 'food_2=cake', pouch)).toBeNull();
        expect(applied(built, 'food_1=cake', pouch)).not.toBeNull();
    });

    test('going back to the small pouch drops what it has no slot for', () => {
        world.inventory.push(row('big_pouch'), row('stamina_coffee'), row('power_coffee'));
        const built = run();
        const big = applied(built, 'pouch=big_pouch+0');
        move(built, 'drink_0=power_coffee').apply(big);
        move(built, 'drink_1=stamina_coffee').apply(big);
        const small = applied(built, 'pouch=worn', big);
        expect(small.drinks.map((d) => d?.hrid ?? null)).toEqual([item('power_coffee'), null, null]);
        expect(small.food[1]?.hrid).toBe(item('gummy'));
        expect(small.food[2] ?? null).toBeNull();
    });

    test('two drinks of one family never share the bar', () => {
        world.inventory.push(row('big_pouch'), row('power_coffee'), row('super_power_coffee'));
        const built = run();
        const big = applied(built, 'pouch=big_pouch+0');
        move(built, 'drink_0=power_coffee').apply(big);
        expect(applied(built, 'drink_1=super_power_coffee', big)).toBeNull();
        expect(applied(built, 'drink_0=super_power_coffee', big)).not.toBeNull();
    });

    test('two foods of one kind never share the bar, as the game pushes the first one off', () => {
        world.inventory.push(row('big_pouch'), row('big_donut'), row('cake'), row('big_cake'));
        const built = run();
        const big = applied(built, 'pouch=big_pouch+0');
        // The donut in slot 0 heals at once like the big one; a cake heals over time and may join it
        expect(applied(built, 'food_1=big_donut', big)).toBeNull();
        expect(applied(built, 'food_2=big_donut', big)).toBeNull();
        expect(applied(built, 'food_0=big_donut', big).food[0].hrid).toBe(item('big_donut'));
        const withCake = applied(built, 'food_2=cake', big);
        expect(withCake).not.toBeNull();
        expect(applied(built, 'food_1=big_cake', withCake)).toBeNull();
        expect(applied(built, 'food_2=big_cake', withCake).food[2].hrid).toBe(item('big_cake'));
    });

    test('a worn food comes back past another of its kind', () => {
        world.inventory.push(row('big_donut'), row('cake'));
        const built = run();
        const changed = applied(built, 'food_1=big_donut', applied(built, 'food_0=cake'));
        const back = applied(built, 'food_0=worn', changed);
        expect(back.food.map((f) => f?.hrid ?? null)).toEqual([item('donut'), item('cake'), null]);
    });

    test('a start that already holds two of one kind is kept, and either one can be swapped out or emptied', () => {
        world.inventory.push(row('cake'), row('big_cake'));
        const food = [{ hrid: item('donut'), triggers: null }, { hrid: item('big_donut'), triggers: null }, null];
        const base = makeBase({ food });
        const built = run({ base });
        const bar = (build) => build.food.map((f) => f?.hrid?.replace('/items/', '') ?? null);
        expect(built.explainCost(base)).toMatchObject({ known: true, coins: 0 });
        expect(bar(applied(built, 'food_0=cake', base))).toEqual(['cake', 'big_donut', null]);
        expect(bar(applied(built, 'food_1=none', base))).toEqual(['donut', null, null]);
        // Going back never makes a second pair
        expect(bar(applied(built, 'food_0=worn', applied(built, 'food_0=cake', base)))).toEqual([
            'donut',
            'cake',
            null,
        ]);
    });

    test('an unheld food or coffee with no price is not offered in either mode; priced only in budget mode', () => {
        const bare = run({ mode: 'budget', budget: 100 });
        expect(names(bare).some((n) => /cake|coffee/.test(n))).toBe(false);
        world.unit = { [item('cake')]: 5, [item('power_coffee')]: 7 };
        const built = run({ mode: 'budget', budget: 100 });
        expect(names(built)).toEqual(expect.arrayContaining(['food_0=cake', 'drink_0=power_coffee']));
        expect(names(built).some((n) => n.includes('stamina_coffee'))).toBe(false);
        expect(names(run()).some((n) => /cake|coffee/.test(n))).toBe(false);
    });

    test('a running cost is never part of the price, and an unpriced one is named', () => {
        world.inventory.push(row('cake'), row('power_coffee'));
        world.unit = { [item('gummy')]: 1 };
        const built = run();
        const build = applied(built, 'food_0=cake');
        move(built, 'drink_0=power_coffee').apply(build);
        const cost = built.explainCost(build);
        expect(cost).toMatchObject({ known: true, coins: 0 });
        expect(cost.runningUnpriced).toEqual([item('cake'), item('power_coffee')]);
    });

    test('a swapped food keeps the threshold of the same pool only, and thresholds scale', () => {
        world.inventory.push(row('cake'));
        const triggers = [{ conditionHrid: '/combat_trigger_conditions/missing_hp', value: 60 }];
        const base = makeBase({
            food: [{ hrid: item('donut'), triggers }, null, null],
        });
        const built = run({ base });
        const cake = applied(built, 'food_0=cake', base);
        expect(cake.food[0].triggers).toEqual(triggers);
        expect(applied(built, 'food_0_threshold_x0.5', cake).food[0].triggers[0].value).toBe(30);
        expect(applied(built, 'food_0_threshold_x1.6', makeBase()).food[0].triggers[0].value).toBe(160);
        expect(applied(built, 'food_0=worn', cake).food[0]).toEqual({ hrid: item('donut'), triggers });
    });
});

describe('back to what the start has', () => {
    test('every filled slot has its way back, and names are unique', () => {
        world.inventory.push(row('cake'), row('power_coffee'));
        const base = makeBase({ drinks: [{ hrid: item('stamina_coffee'), triggers: null }, null, null] });
        const built = run({ base });
        expect(new Set(names(built)).size).toBe(built.moves.length);
        expect(names(built)).toEqual(
            expect.arrayContaining([
                'main_hand=worn',
                'ring=worn',
                'pouch=worn',
                'ability_1=worn',
                'food_0=worn',
                'food_1=worn',
                'drink_0=worn',
                'food_0=none',
                'food_1=none',
                'drink_0=none',
            ])
        );
        expect(names(built)).not.toContain('ability_1=none');
        for (const [change, back] of [
            ['food_0=cake', 'food_0=worn'],
            ['food_0=none', 'food_0=worn'],
            ['drink_0=power_coffee', 'drink_0=worn'],
            ['drink_0=none', 'drink_0=worn'],
        ]) {
            const changed = applied(built, change, base);
            expect(applied(built, back, changed)).toEqual(base);
            expect(applied(built, back, base)).toBeNull();
        }
    });

    test('a worn ability or food that moved to another slot is swapped back', () => {
        world.abilities.push({ abilityHrid: '/abilities/bonk', level: 3, experience: 0 });
        const built = run();
        const moved = applied(built, 'ability_2=thump', applied(built, 'ability_1=bonk'));
        expect(applied(built, 'ability_1=worn', moved).abilities.slice(1, 3)).toEqual([
            abilityDTO('thump'),
            abilityDTO('bonk', 3),
        ]);
    });

    test('a worn coffee comes back past another of its family', () => {
        world.inventory.push(row('big_pouch'), row('power_coffee'), row('super_power_coffee'), row('stamina_coffee'));
        const base = makeBase({
            equipment: { ...makeBase().equipment, [slot('pouch')]: worn('big_pouch') },
            drinks: [{ hrid: item('power_coffee'), triggers: null }, null, null],
        });
        const built = run({ base });
        const changed = applied(built, 'drink_1=super_power_coffee', applied(built, 'drink_0=stamina_coffee', base));
        const back = applied(built, 'drink_0=worn', changed);
        expect(back.drinks.map((d) => d?.hrid ?? null)).toEqual([item('power_coffee'), item('stamina_coffee'), null]);
    });

    test('a start with more food than its pouch holds is restored only with that pouch', () => {
        world.inventory.push(row('cake'), row('big_pouch'));
        const food = ['donut', 'gummy', 'cake'].map((name) => ({ hrid: item(name), triggers: null }));
        const base = makeBase({ food });
        const built = run({ base });
        const bigger = applied(built, 'pouch=big_pouch+0', base);
        const small = applied(built, 'pouch=worn', bigger);
        expect(small.food[2]).toBeNull();
        // The start's own pouch: the start's own bar is allowed back on it
        expect(applied(built, 'food_2=worn', small)).toEqual(base);
    });
});

describe('ability triggers', () => {
    const row = (value) => ({
        dependencyHrid: '/combat_trigger_dependencies/self',
        conditionHrid: '/combat_trigger_conditions/missing_hp',
        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
        value,
    });
    const withBar = (...abilities) => makeBase({ abilities: [null, ...abilities, null, null].slice(0, 5) });
    const triggerMoves = (built) => names(built).filter((n) => n.includes('_triggers='));

    test('a hand-set trigger can be given up for the default, and taken back', () => {
        const base = withBar(abilityDTO('thump', 5, [row(30)]));
        const built = run({ base });
        const given = applied(built, 'ability_1_triggers=default', base);
        expect(given.abilities[1]).toEqual(abilityDTO('thump', 5, null));
        expect(built.costOf(given)).toBe(0);
        expect(applied(built, 'ability_1=worn', given).abilities[1].triggers).toEqual([row(30)]);
        // Nothing left to give up
        expect(applied(built, 'ability_1_triggers=default', given)).toBeNull();
    });

    test('no condition at all counts as hand-set when the default has one', () => {
        const [hrid, detail] = ability('bonk');
        const data = {
            ...gameData,
            abilityDetailMap: {
                ...gameData.abilityDetailMap,
                [hrid]: { ...detail, defaultCombatTriggers: [row(100)] },
            },
        };
        const base = withBar(abilityDTO('bonk', 5, []));
        const built = buildMoves({ base, gameData: data });
        expect(applied(built, 'ability_1_triggers=default', base).abilities[1].triggers).toBeNull();
    });

    test('no move when every trigger is already the default, written out or not', () => {
        expect(triggerMoves(run({ base: withBar(abilityDTO('thump', 5, null)) }))).toEqual([]);
        expect(triggerMoves(run({ base: withBar(abilityDTO('thump', 5, [])) }))).toEqual([]);
    });

    test('the trigger follows its ability through a change of casting order', () => {
        const base = withBar(abilityDTO('thump', 5, [row(30)]), abilityDTO('bonk', 5, null));
        const built = run({ base });
        const swapped = structuredClone(base);
        swapped.abilities = [null, base.abilities[2], base.abilities[1], null, null];
        expect(applied(built, 'ability_2_triggers=default', swapped).abilities[2].triggers).toBeNull();
        expect(applied(built, 'ability_1_triggers=default', swapped)).toBeNull();
    });
});
