/**
 * A small slice of game data and a slash player in a Taurus Slasher, for the Switch weapon tests. Shapes are the
 * game's: equipment keyed by `/equipment_types/...`, items by `/items/...`, abilities by `/abilities/...`. The Taurus
 * Slasher hrids are real (two-hand, finisher 0.3 plain and 0.32 refined); the other stats are illustrative.
 */

export const TWO = '/equipment_types/two_hand';
export const MAIN = '/equipment_types/main_hand';
export const OFF = '/equipment_types/off_hand';
export const BODY = '/equipment_types/body';
export const FEET = '/equipment_types/feet';
export const CHARM = '/equipment_types/charm';

const req = (skill, level) => [{ skillHrid: `/skills/${skill}`, level }];
const weapon = (name, type, itemLevel, stats, levelRequirements = []) => ({
    name,
    itemLevel,
    isTradable: true,
    equipmentDetail: { type, combatStats: stats, levelRequirements },
});
const drink = (name, unique, type, itemLevel) => ({
    name,
    itemLevel,
    categoryHrid: '/item_categories/drink',
    consumableDetail: {
        buffs: [{ uniqueHrid: unique, typeHrid: type }],
        usableInActionTypeMap: { '/action_types/combat': true },
        // The game watches a coffee by its buff: Super Melee Coffee's trigger names `melee_coffee`
        defaultCombatTriggers: [{ conditionHrid: `/combat_trigger_conditions/${unique.split('/').pop()}` }],
    },
});
const damage = (style, element) => ({
    abilityEffects: [{ effectType: '/ability_effect_types/damage', combatStyleHrid: `/combat_styles/${style}` }],
    ...(element ? { damageType: element } : {}),
});
const buff = (type, skill) => ({
    abilityEffects: [
        {
            effectType: '/ability_effect_types/buff',
            buffs: [{ typeHrid: type, ...(skill ? { multiplierForSkillHrid: skill } : {}) }],
        },
    ],
});

/** An ability book: `/item_categories/ability_book` with `abilityBookDetail` */
const book = (name, slug, experienceGain) => ({
    name,
    categoryHrid: '/item_categories/ability_book',
    isTradable: true,
    abilityBookDetail: { abilityHrid: `/abilities/${slug}`, levelRequirements: [], experienceGain },
});

export function gameData() {
    return {
        itemDetailMap: {
            // Real hrids; finisher 0.3 plain, 0.32 refined
            '/items/taurus_slasher': weapon('Taurus Slasher', TWO, 90, { slashDamage: 0.8, finisher: 0.3 }),
            '/items/taurus_slasher_refined': weapon('Taurus Slasher ★', TWO, 90, {
                slashDamage: 0.9,
                finisher: 0.32,
            }),
            '/items/vampiric_bow': weapon('Vampiric Bow', TWO, 85, { rangedDamage: 0.6 }, req('ranged', 85)),
            '/items/cursed_bow': weapon('Cursed Bow', TWO, 95, { rangedDamage: 0.8 }, req('ranged', 95)),
            '/items/cursed_bow_refined': weapon('Cursed Bow ★', TWO, 95, { rangedDamage: 0.9 }, req('ranged', 95)),
            '/items/sundering_crossbow': weapon('Sundering Crossbow', MAIN, 95, { rangedDamage: 0.7 }),
            '/items/furious_spear': weapon('Furious Spear', TWO, 95, { stabDamage: 0.8 }),
            '/items/chaotic_flail': weapon('Chaotic Flail', TWO, 95, { smashDamage: 0.8 }),
            '/items/griffin_bulwark': weapon('Griffin Bulwark', TWO, 95, { defensiveDamage: 0.8, armor: 50 }),
            '/items/regal_sword': weapon('Regal Sword', MAIN, 95, { slashDamage: 0.7 }),
            '/items/blazing_trident': weapon(
                'Blazing Trident',
                TWO,
                95,
                { magicDamage: 0.8, damageType: '/damage_types/fire' },
                req('magic', 95)
            ),
            '/items/manticore_shield': weapon('Manticore Shield', OFF, 85, { rangedAccuracy: 0.1, armor: 10 }),
            // No style at all: an off hand every weapon keeps
            '/items/neutral_shield': weapon('Neutral Shield', OFF, 85, { armor: 10 }),
            '/items/vision_shield': weapon('Vision Shield', OFF, 85, { stabAccuracy: 0.1, armor: 10 }),
            '/items/maelstrom_plate_body': weapon('Maelstrom Plate Body', BODY, 95, { stabAccuracy: 0.1, armor: 30 }),
            '/items/kraken_tunic': weapon('Kraken Tunic', BODY, 95, { rangedDamage: 0.1 }, req('ranged', 95)),
            '/items/kraken_tunic_refined': weapon('Kraken Tunic ★', BODY, 95, { rangedDamage: 0.12 }),
            '/items/revenant_tunic': weapon('Revenant Tunic', BODY, 85, { rangedDamage: 0.08 }),
            '/items/royal_fire_robe_top': weapon('Royal Fire Robe Top', BODY, 95, {
                magicDamage: 0.1,
                fireAmplify: 0.1,
            }),
            // Every style at once: fits any family, never swapped out
            '/items/philosophers_necklace': weapon("Philosopher's Necklace", '/equipment_types/neck', 90, {
                stabDamage: 0.05,
                slashDamage: 0.05,
                smashDamage: 0.05,
                rangedDamage: 0.05,
                magicDamage: 0.05,
            }),
            '/items/ranger_necklace': weapon('Ranger Necklace', '/equipment_types/neck', 90, { rangedDamage: 0.05 }),
            '/items/pathbreaker_boots': weapon('Pathbreaker Boots', FEET, 95, { armor: 20 }),
            '/items/expert_melee_charm': weapon('Melee Charm', CHARM, 50, { focusTraining: '/skills/melee' }),
            '/items/expert_ranged_charm': weapon('Ranged Charm', CHARM, 50, { focusTraining: '/skills/ranged' }),
            '/items/untradable_cape': {
                ...weapon('Cape', '/equipment_types/back', 50, { armor: 1 }),
                isTradable: false,
            },
            '/items/melee_coffee': drink('melee_coffee', '/buff_uniques/melee_coffee', '/buff_types/melee_level', 1),
            '/items/super_melee_coffee': drink(
                'super_melee_coffee',
                '/buff_uniques/melee_coffee',
                '/buff_types/melee_level',
                2
            ),
            '/items/ranged_coffee': drink(
                'ranged_coffee',
                '/buff_uniques/ranged_coffee',
                '/buff_types/ranged_level',
                1
            ),
            '/items/super_ranged_coffee': drink(
                'super_ranged_coffee',
                '/buff_uniques/ranged_coffee',
                '/buff_types/ranged_level',
                2
            ),
            '/items/wisdom_coffee': drink('wisdom_coffee', '/buff_uniques/wisdom_coffee', '/buff_types/wisdom', 1),
            // Ability books, the game's shape; XP per read differs per book so a hard-coded figure shows up
            '/items/critical_aura': book('Critical Aura', 'critical_aura', 400),
            '/items/puncture': book('Puncture', 'puncture', 500),
            '/items/pestilent_shot': book('Pestilent Shot', 'pestilent_shot', 500),
            '/items/steady_shot': book('Steady Shot', 'steady_shot', 250),
            '/items/fireball': book('Fireball', 'fireball', 500),
        },
        abilityDetailMap: {
            '/abilities/fierce_aura': {
                name: 'Fierce Aura',
                isSpecialAbility: true,
                ...buff('/buff_types/physical_amplify', '/skills/melee'),
            },
            '/abilities/critical_aura': {
                name: 'Critical Aura',
                isSpecialAbility: true,
                ...buff('/buff_types/critical_rate'),
            },
            '/abilities/cleave': { name: 'Cleave', ...damage('slash') },
            '/abilities/maim': { name: 'Maim', ...damage('slash') },
            '/abilities/puncture': { name: 'Puncture', ...damage('stab') },
            '/abilities/precision': { name: 'Precision', ...buff('/buff_types/accuracy') },
            '/abilities/pestilent_shot': { name: 'Pestilent Shot', ...damage('ranged') },
            '/abilities/steady_shot': { name: 'Steady Shot', ...damage('ranged') },
            '/abilities/fireball': { name: 'Fireball', ...damage('magic', '/damage_types/fire') },
        },
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, level) => level * 2),
        // Experience at the start of each level, 0 through 200 (the game's is steeper; the shape is the same)
        levelExperienceTable: Array.from({ length: 201 }, (_, level) => (level <= 1 ? 0 : 1000 * (level - 1))),
    };
}

export const trig = (condition) => [
    {
        dependencyHrid: '/combat_trigger_dependencies/self',
        conditionHrid: `/combat_trigger_conditions/${condition}`,
        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
        value: 10,
    },
];

/** A slash player in a Taurus Slasher, keyed the way the game keys a DTO */
export function slasher({ hrid = 'player1', refined = false, level = 10 } = {}) {
    return {
        hrid,
        staminaLevel: 100,
        intelligenceLevel: 100,
        attackLevel: 100,
        meleeLevel: 100,
        defenseLevel: 100,
        rangedLevel: 100,
        magicLevel: 50,
        equipment: {
            [TWO]: {
                hrid: refined ? '/items/taurus_slasher_refined' : '/items/taurus_slasher',
                enhancementLevel: level,
            },
            [BODY]: { hrid: '/items/maelstrom_plate_body', enhancementLevel: 8 },
            [FEET]: { hrid: '/items/pathbreaker_boots', enhancementLevel: 5 },
            '/equipment_types/neck': { hrid: '/items/philosophers_necklace', enhancementLevel: 5 },
            [CHARM]: { hrid: '/items/expert_melee_charm', enhancementLevel: 0 },
        },
        abilities: [
            { hrid: '/abilities/fierce_aura', level: 50, triggers: trig('current_hp') },
            { hrid: '/abilities/cleave', level: 60, triggers: trig('current_mp') },
            { hrid: '/abilities/maim', level: 40, triggers: trig('fierce_aura') },
            { hrid: '/abilities/precision', level: 30, triggers: trig('melee_coffee') },
            null,
        ],
        food: [null, null, null],
        drinks: [{ hrid: '/items/melee_coffee', triggers: trig('melee_coffee') }, null, null],
        houseRooms: {},
    };
}

export const learned = [
    { abilityHrid: '/abilities/critical_aura', level: 20 },
    { abilityHrid: '/abilities/pestilent_shot', level: 35 },
    { abilityHrid: '/abilities/steady_shot', level: 10 },
];

/** Inventory rows: duplicates at two levels, a ★ held at +10, a +5 tunic */
export const inventory = [
    { itemHrid: '/items/cursed_bow', enhancementLevel: 3, count: 1, itemLocationHrid: '/item_locations/inventory' },
    { itemHrid: '/items/cursed_bow', enhancementLevel: 7, count: 1, itemLocationHrid: '/item_locations/inventory' },
    {
        itemHrid: '/items/cursed_bow_refined',
        enhancementLevel: 10,
        count: 1,
        itemLocationHrid: '/item_locations/inventory',
    },
    { itemHrid: '/items/kraken_tunic', enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/inventory' },
    // A listing on the market is not held
    {
        itemHrid: '/items/kraken_tunic',
        enhancementLevel: 8,
        count: 1,
        itemLocationHrid: '/item_locations/marketplace',
    },
];
