/**
 * A `profile_shared` profile's combat fields, in the shape described from two messages read on the test
 * server; this is not a captured message. Names and ids are made up, as are the magic level, the
 * enhancing row, `sharableCharacter.id` and the consumable rows' `characterID`, `count` and `hash`.
 * Skill rows carry total experience; `combatConsumables` lists what is set (3 food then 3 drinks at most,
 * `[]` for none); the trigger maps hold an explicit list per equipped hrid.
 */
const consumable = (characterID, name) => ({
    characterID,
    itemLocationHrid: '/item_locations/inventory',
    itemHrid: `/items/${name}`,
    enhancementLevel: 0,
    count: 100,
    hash: `${characterID}::/item_locations/inventory::/items/${name}::0`,
});

export function buildCombatProfile(characterID, { name = 'Mate', hasMooPass = true, consumables } = {}) {
    const kit = consumables ?? ['spaceberry_cake', 'star_fruit_yogurt', 'ultra_magic_coffee'];
    return {
        sharableCharacter: { id: characterID, name, hasMooPass },
        characterSkills: [
            { characterID, skillHrid: '/skills/attack', level: 100, experience: 10000000 },
            { characterID, skillHrid: '/skills/magic', level: 186, experience: 1377982640.6985395 },
            { characterID, skillHrid: '/skills/enhancing', level: 90, experience: 5000000 },
        ],
        wearableItemMap: {
            '/item_locations/main_hand': {
                itemLocationHrid: '/item_locations/main_hand',
                itemHrid: '/items/profile_sword',
                enhancementLevel: 5,
            },
        },
        equippedAbilities: [{ characterID, abilityHrid: '/abilities/poke', level: 40, slotNumber: 1 }],
        characterHouseRoomMap: {},
        guildBuffLevelMap: {},
        combatConsumables: kit.map((item) => consumable(characterID, item)),
        abilityCombatTriggersMap: { '/abilities/poke': [] },
        consumableCombatTriggersMap: Object.fromEntries(kit.map((item) => [`/items/${item}`, []])),
        characterAchievements: [],
    };
}
