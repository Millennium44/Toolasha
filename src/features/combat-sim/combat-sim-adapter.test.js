/**
 * Tests for the guild shrine helpers in the combat sim adapter.
 *
 * The server sends resolved guild buffs and never the levels behind them, so
 * every "what would one more level do" answer rests on this arithmetic being the
 * same arithmetic the game does. It is checked against the values a live client
 * dump showed: Force combat damage is 0.003 × level as a ratio boost, Scholar
 * wisdom 0.005 × level as a flat boost.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    clientData: null,
    guildBuffLevels: {},
    guildBuildingLevels: {},
    characterData: null,
    currentSkills: null,
    equippedAbilities: [],
    equipment: new Map(),
    shrineCapturedAt: null,
    shrineHydrated: false,
    personalActionTypeBuffsMap: null,
    taskMonsters: [],
    taskMonsterRemaining: {},
    /** What dataManager.getPartyMembers() answers: the roster the panel builds from */
    partyMembers: [],
    /** The shared profiles IndexedDB is holding */
    profileList: [],
    /** Runs inside the profile read, so a test can land a character switch in it */
    onProfileRead: null,
    /** Captures `view-loadout.js` is holding: `{characterId, context, hasLoadout, capturedAt, loadout}` */
    sharedLoadouts: [],
    /** What dataManager.getMooPassBuffs() answers for the current character */
    mooPassBuffs: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.clientData,
        getSkills: () => mocks.currentSkills,
        getCharacterGuildBuffLevel: (hrid) => mocks.guildBuffLevels[hrid] || 0,
        getGuildBuildingLevel: (hrid) => mocks.guildBuildingLevels[hrid] || 0,
        getGuildShrineCapturedAt: () => mocks.shrineCapturedAt,
        isGuildShrineHydrated: () => mocks.shrineHydrated,
        getEquippedAbilities: () => mocks.equippedAbilities.map((entry) => ({ ...entry })),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffs: () => [],
        getMooPassBuffs: () => mocks.mooPassBuffs,
        getActiveTaskMonsterHrids: () => mocks.taskMonsters,
        getActiveTaskMonsterRemaining: () => mocks.taskMonsterRemaining,
        getPartyMembers: () => ({
            members: mocks.partyMembers.map((member) => ({ ...member })),
            source: mocks.partyMembers.length ? 'battle' : 'none',
            updatedAt: 1,
        }),
        battleData: null,
        get characterData() {
            return mocks.characterData;
        },
        get characterEquipment() {
            return mocks.equipment;
        },
        get personalActionTypeBuffsMap() {
            return mocks.personalActionTypeBuffsMap;
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => {
            mocks.onProfileRead?.();
            return mocks.profileList;
        },
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => null, getSettingValue: (_k, d) => d } }));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../api/marketplace.js', () => ({ default: {} }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));
// The adapter now reaches profit-helpers for the drop-sale tax, which pulls in
// these market-touching modules at load; stub them so the import graph is inert.
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 0,
    getItemPrices: () => ({}),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));
vi.mock('../../utils/view-loadout.js', () => ({
    VIEW_LOADOUT_CONTEXT: { Party: 'party', GuildTrial: 'guild_trial' },
    getLoadout: (id, context) =>
        mocks.sharedLoadouts.find(
            (entry) => entry.characterId === String(id) && (context === undefined || entry.context === context)
        ) ?? null,
}));

const {
    getGuildBuffDetailMap,
    guildBuffMaxLevel,
    synthesizeGuildBuffs,
    applyGuildBuffLevel,
    readGuildShrineLevels,
    readGuildShrineCaps,
    readGuildShrineSnapshot,
    buildGuildBuffsFromLevels,
    buildPlayerDTO,
    buildAllPlayerDTOs,
    buildPlayerDTOFromProfile,
    buildPlayerDTOFromLoadout,
    applySharedLoadoutToDTO,
    parseShykaiImport,
    buildShykaiExportPlayer,
    taxedDropValue,
    getCurrentCombatZone,
    getLabyrinthMonsters,
} = await import('./combat-sim-adapter.js');
const { MARKET_TAX, COWBELL_BAG_TAX } = await import('../../utils/profit-constants.js');

afterEach(() => {
    mocks.currentSkills = null;
});

test('a player DTO uses skills_updated levels instead of the login array', () => {
    mocks.clientData = { itemDetailMap: {}, abilityDetailMap: {} };
    mocks.characterData = { characterSkills: [{ skillHrid: '/skills/attack', level: 50 }] };
    // data-manager replaces its current skills array on skills_updated;
    // characterData.characterSkills still refers to the original login array.
    mocks.currentSkills = [{ skillHrid: '/skills/attack', level: 51 }];
    expect(buildPlayerDTO().attackLevel).toBe(51);
});

/**
 * The player list the Configure tab starts from.
 *
 * It used to read `partyInfo.partySlotMap` straight, which is frozen at page
 * load, so a party joined afterwards never reached the panel. It now asks
 * dataManager for the party, which prefers the roster the last battle stated.
 */
describe('the party a sim is built for', () => {
    beforeEach(() => {
        mocks.characterData = { character: { id: 'me', name: 'Milkman' }, characterSkills: [] };
        mocks.clientData = { itemDetailMap: {}, abilityDetailMap: {} };
        mocks.partyMembers = [];
        mocks.profileList = [];
        mocks.onProfileRead = null;
        mocks.sharedLoadouts = [];
    });

    test('is the roster dataManager reports, not the login slot map', async () => {
        mocks.characterData.partyInfo = { partySlotMap: { 1: { characterID: 'me' } } };
        mocks.partyMembers = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'ally', characterName: 'Ally' },
        ];
        mocks.profileList = [{ characterID: 'ally', characterName: 'Ally', profile: {} }];

        const { playerInfo, selfHrid } = await buildAllPlayerDTOs();

        expect(playerInfo.map((entry) => entry.name)).toEqual(['Milkman', 'Ally']);
        expect(selfHrid).toBe('player1');
    });

    test('selfOnly builds this character alone, in a party of three', async () => {
        mocks.partyMembers = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'ally', characterName: 'Ally' },
            { characterID: 'ghost', characterName: 'Ghost' },
        ];
        mocks.profileList = [{ characterID: 'ally', characterName: 'Ally', profile: {} }];

        const built = await buildAllPlayerDTOs({ selfOnly: true });

        expect(built.playerInfo).toEqual([{ hrid: 'player1', name: 'Milkman' }]);
        expect(built.players).toHaveLength(1);
        expect(built.players[0].debuffOnLevelGap).toBe(0);
        expect(built.selfHrid).toBe('player1');
        expect(built.missingMembers).toEqual([]);
        expect(built.profileStatus).toEqual([]);
    });

    test('a member with no shared profile is named as missing rather than invented', async () => {
        mocks.partyMembers = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'ally', characterName: 'Ally' },
        ];

        const { players, missingMembers } = await buildAllPlayerDTOs();

        expect(players).toHaveLength(1);
        expect(missingMembers).toEqual(['Ally']);
    });

    test('says how old each member profile is and loads a gearless one anyway', async () => {
        const now = Date.now();
        mocks.partyMembers = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'ally', characterName: 'Ally' },
            { characterID: 'shy', characterName: 'Shy' },
            { characterID: 'ghost', characterName: 'Ghost' },
        ];
        mocks.clientData = {
            itemDetailMap: { '/items/granite_bludgeon': { equipmentDetail: { type: '/equipment_types/two_hand' } } },
            abilityDetailMap: {},
        };
        // Entries as websocket.js stores them: the parsed profile_shared with its capture stamp
        mocks.profileList = [
            {
                characterID: 'ally',
                characterName: 'Ally',
                timestamp: now - 3 * 24 * 60 * 60 * 1000,
                profile: {
                    wearableItemMap: {
                        '/item_locations/two_hand': {
                            itemLocationHrid: '/item_locations/two_hand',
                            itemHrid: '/items/granite_bludgeon',
                            enhancementLevel: 5,
                        },
                    },
                },
            },
            // Hidden equipment, captured while not partied: no wearableItemMap entries at all
            { characterID: 'shy', characterName: 'Shy', profile: { hideWearableItems: true, wearableItemMap: {} } },
        ];

        const { players, missingMembers, profileStatus } = await buildAllPlayerDTOs();

        expect(players).toHaveLength(3);
        expect(players[1].equipment['/equipment_types/two_hand'].hrid).toBe('/items/granite_bludgeon');
        expect(missingMembers).toEqual(['Ghost']);
        expect(profileStatus).toEqual([
            expect.objectContaining({ hrid: 'player2', name: 'Ally', found: true, stale: true, gearless: false }),
            expect.objectContaining({ hrid: 'player3', name: 'Shy', capturedAt: null, gearless: true, hidden: true }),
            expect.objectContaining({ hrid: null, name: 'Ghost', found: false }),
        ]);
    });

    test('a character switch inside the profile read builds nobody rather than a mixed party', async () => {
        mocks.partyMembers = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'ally', characterName: 'Ally' },
        ];
        mocks.profileList = [{ characterID: 'ally', characterName: 'Ally', profile: {} }];
        mocks.onProfileRead = () => {
            mocks.characterData = { character: { id: 'alt', name: 'Alt' }, characterSkills: [] };
        };

        const { players, profileStatus } = await buildAllPlayerDTOs();

        expect(players).toEqual([]);
        expect(profileStatus).toEqual([]);
    });

    test('an emptied slot map is a solo player, not an empty panel', async () => {
        // Mid-dungeon the game clears partySlotMap outright; the old truthiness
        // check took `{}` as a party and built nobody at all
        mocks.characterData.partyInfo = { partySlotMap: {} };

        const { players, playerInfo } = await buildAllPlayerDTOs();

        expect(players).toHaveLength(1);
        expect(playerInfo[0].name).toBe('Milkman');
    });
});

/**
 * A loadout as the game shares it (`loadout_shared`): gear keyed by item location,
 * rows carrying the owner's characterID, no skill levels.
 */
function sharedLoadout(characterID, overrides = {}) {
    return {
        sharableCharacter: { name: 'Ally', gameMode: 'standard', isOnline: true },
        hasLoadout: true,
        actionTypeHrid: '/action_types/combat',
        wearableItemMap: {
            '/item_locations/main_hand': {
                itemLocationHrid: '/item_locations/main_hand',
                itemHrid: '/items/rippling_trident',
                enhancementLevel: 10,
                count: 1,
                characterID,
            },
        },
        missingItemLocationHridMap: {},
        equippedAbilities: [
            { abilityHrid: '/abilities/mystic_aura', level: 25, experience: 0, slotNumber: 0, characterID },
            { abilityHrid: '/abilities/aqua_arrow', level: 60, experience: 0, slotNumber: 1, characterID },
        ],
        combatConsumables: [
            { itemHrid: '/items/spaceberry_cake', itemLocationHrid: '', count: 80 },
            { itemHrid: '/items/wisdom_coffee', itemLocationHrid: '', count: 40 },
        ],
        abilityCombatTriggersMap: {
            '/abilities/aqua_arrow': [
                {
                    dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
                    conditionHrid: '/combat_trigger_conditions/current_hp',
                    comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                    value: 1,
                },
            ],
        },
        consumableCombatTriggersMap: {},
        ...overrides,
    };
}

describe('a party member with a shared party loadout', () => {
    const clientData = {
        itemDetailMap: {
            '/items/granite_bludgeon': { equipmentDetail: { type: '/equipment_types/two_hand' } },
            '/items/rippling_trident': { equipmentDetail: { type: '/equipment_types/main_hand' } },
            '/items/spaceberry_cake': { categoryHrid: '/item_categories/food' },
            '/items/wisdom_coffee': { categoryHrid: '/item_categories/drink' },
        },
        abilityDetailMap: { '/abilities/mystic_aura': { isSpecialAbility: true } },
    };
    const allyProfile = () => ({
        characterID: 'ally',
        characterName: 'Ally',
        timestamp: Date.now(),
        profile: {
            characterSkills: [
                { skillHrid: '/skills/magic', level: 95 },
                { skillHrid: '/skills/stamina', level: 88 },
            ],
            characterHouseRoomMap: { a: { houseRoomHrid: '/house_rooms/library', level: 6 } },
            // What they happened to be wearing when the profile was opened
            wearableItemMap: {
                '/item_locations/two_hand': {
                    itemLocationHrid: '/item_locations/two_hand',
                    itemHrid: '/items/granite_bludgeon',
                    enhancementLevel: 5,
                },
            },
        },
    });

    beforeEach(() => {
        mocks.characterData = { character: { id: 'me', name: 'Milkman' }, characterSkills: [] };
        mocks.clientData = clientData;
        mocks.partyMembers = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'ally', characterName: 'Ally' },
        ];
        mocks.profileList = [allyProfile()];
        mocks.onProfileRead = null;
        mocks.sharedLoadouts = [];
    });

    test('fights in the loadout gear, abilities and consumables, with the profile levels and house', async () => {
        mocks.sharedLoadouts = [
            {
                characterId: 'ally',
                context: 'party',
                hasLoadout: true,
                capturedAt: 1234,
                loadout: sharedLoadout('ally'),
            },
        ];

        const { players, profileStatus } = await buildAllPlayerDTOs();
        const ally = players[1];

        expect(ally.equipment).toEqual({
            '/equipment_types/main_hand': { hrid: '/items/rippling_trident', enhancementLevel: 10 },
        });
        expect(ally.abilities[0]).toMatchObject({ hrid: '/abilities/mystic_aura', level: 25 });
        expect(ally.abilities[1]).toMatchObject({ hrid: '/abilities/aqua_arrow', level: 60 });
        expect(ally.abilities[1].triggers).toHaveLength(1);
        expect(ally.food[0]).toMatchObject({ hrid: '/items/spaceberry_cake' });
        expect(ally.drinks[0]).toMatchObject({ hrid: '/items/wisdom_coffee' });
        expect(ally.magicLevel).toBe(95);
        expect(ally.staminaLevel).toBe(88);
        expect(ally.houseRooms).toEqual({ '/house_rooms/library': 6 });
        expect(profileStatus[0]).toMatchObject({ name: 'Ally', gearSource: 'loadout', loadoutCapturedAt: 1234 });
    });

    test("the last fight's food and triggers give way to a profile shared after it", async () => {
        const dataManager = (await import('../../core/data-manager.js')).default;
        const fight = {
            players: [
                {
                    character: { id: 'ally' },
                    combatConsumables: [{ itemHrid: '/items/donut' }, { itemHrid: '/items/wisdom_coffee' }],
                    abilityCombatTriggersMap: {},
                    consumableCombatTriggersMap: {},
                },
            ],
        };
        const withKit = (timestamp) => {
            const profile = allyProfile();
            profile.timestamp = timestamp;
            profile.profile.consumableCombatTriggersMap = { '/items/spaceberry_cake': [] };
            return profile;
        };
        try {
            dataManager.battleData = fight;
            dataManager.battleDataReceivedAt = 1_000;
            mocks.profileList = [withKit(2_000)];
            let { players } = await buildAllPlayerDTOs();
            expect(players[1].food[0]).toMatchObject({ hrid: '/items/spaceberry_cake' });
            expect(players[1].drinks[0]?.hrid ?? null).toBe(null);

            // The fight came after the profile: its kit is the newer one
            mocks.profileList = [withKit(500)];
            ({ players } = await buildAllPlayerDTOs());
            expect(players[1].food[0]).toMatchObject({ hrid: '/items/donut' });
            expect(players[1].drinks[0]).toMatchObject({ hrid: '/items/wisdom_coffee' });

            // A newer profile with no consumable trigger map has no kit to give: the fight's stays
            const bare = withKit(2_000);
            delete bare.profile.consumableCombatTriggersMap;
            mocks.profileList = [bare];
            ({ players } = await buildAllPlayerDTOs());
            expect(players[1].food[0]).toMatchObject({ hrid: '/items/donut' });

            // An empty map lists no kit either
            const empty = withKit(2_000);
            empty.profile.consumableCombatTriggersMap = {};
            mocks.profileList = [empty];
            ({ players } = await buildAllPlayerDTOs());
            expect(players[1].food[0]).toMatchObject({ hrid: '/items/donut' });
            expect(players[1].drinks[0]).toMatchObject({ hrid: '/items/wisdom_coffee' });
        } finally {
            dataManager.battleData = null;
            delete dataManager.battleDataReceivedAt;
        }
    });

    test('keeps worn gear when the only capture is a trial loadout, and says so', async () => {
        mocks.sharedLoadouts = [
            {
                characterId: 'ally',
                context: 'guild_trial',
                hasLoadout: true,
                capturedAt: 1,
                loadout: sharedLoadout('ally'),
            },
        ];

        const { players, profileStatus } = await buildAllPlayerDTOs();

        expect(players[1].equipment['/equipment_types/two_hand'].hrid).toBe('/items/granite_bludgeon');
        expect(profileStatus[0]).toMatchObject({ gearSource: 'profile', loadoutCapturedAt: null });
    });

    test('keeps worn gear when the player has no loadout set', async () => {
        mocks.sharedLoadouts = [
            {
                characterId: 'ally',
                context: 'party',
                hasLoadout: false,
                capturedAt: 1,
                loadout: sharedLoadout('ally', { hasLoadout: false, wearableItemMap: {}, equippedAbilities: [] }),
            },
        ];

        const { players, profileStatus } = await buildAllPlayerDTOs();

        expect(players[1].equipment['/equipment_types/two_hand'].hrid).toBe('/items/granite_bludgeon');
        expect(profileStatus[0].gearSource).toBe('profile');
    });

    test('loadout abilities go into the sim in slot order, whatever order the payload lists them', () => {
        const dto = { equipment: {}, abilities: [], food: [], drinks: [] };
        const loadout = {
            hasLoadout: true,
            wearableItemMap: {},
            combatConsumables: [],
            equippedAbilities: [
                { abilityHrid: '/abilities/c', level: 3, slotNumber: 3 },
                { abilityHrid: '/abilities/a', level: 1, slotNumber: 1 },
                { abilityHrid: '/abilities/b', level: 2, slotNumber: 2 },
            ],
        };

        applySharedLoadoutToDTO(dto, loadout, clientData);

        expect(dto.abilities.slice(1, 4).map((a) => a?.hrid)).toEqual(['/abilities/a', '/abilities/b', '/abilities/c']);
    });

    test('applySharedLoadoutToDTO leaves a DTO alone for hasLoadout:false', () => {
        const dto = { equipment: { keep: true }, abilities: [], food: [], drinks: [] };
        expect(applySharedLoadoutToDTO(dto, { hasLoadout: false }, clientData)).toBe(false);
        expect(dto.equipment).toEqual({ keep: true });
    });

    test('opening one loadout in the sim takes levels from their cached profile when there is one', async () => {
        const entry = { characterId: 'ally', name: 'Ally', hasLoadout: true, loadout: sharedLoadout('ally') };

        const built = await buildPlayerDTOFromLoadout(entry);

        expect(built.levelsFrom).toBe('profile');
        expect(built.dto.magicLevel).toBe(95);
        expect(built.dto.equipment['/equipment_types/main_hand'].enhancementLevel).toBe(10);
    });

    test('a cached profile that lacks some combat levels names them, a complete one names none', async () => {
        const entry = { characterId: 'ally', name: 'Ally', hasLoadout: true, loadout: sharedLoadout('ally') };
        const skills = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
        const profileWith = (rows) => {
            const cached = allyProfile();
            return { ...cached, profile: { ...cached.profile, characterSkills: rows } };
        };
        const row = (name, level = 90) => ({ skillHrid: `/skills/${name}`, level });

        mocks.profileList = [
            profileWith([...skills.filter((s) => s !== 'attack' && s !== 'magic').map((s) => row(s)), row('magic', 0)]),
        ];
        const partial = await buildPlayerDTOFromLoadout(entry);
        expect(partial.levelsFrom).toBe('profile');
        expect(partial.dto.attackLevel).toBe(1);
        expect(partial.dto.unknownLevels).toEqual(['attackLevel', 'magicLevel']);

        mocks.profileList = [profileWith(skills.map((s) => row(s)))];
        const full = await buildPlayerDTOFromLoadout(entry);
        expect(full.dto.unknownLevels).toBeUndefined();
    });

    test('opening one loadout with no cached profile says the levels are unknown', async () => {
        mocks.profileList = [];
        const entry = { characterId: 'ally', name: 'Ally', hasLoadout: true, loadout: sharedLoadout('ally') };

        const built = await buildPlayerDTOFromLoadout(entry);

        expect(built.levelsFrom).toBeNull();
        expect(built.dto.magicLevel).toBe(1);
        expect(built.dto.equipment['/equipment_types/main_hand'].hrid).toBe('/items/rippling_trident');
    });

    test('an explicit loadout id never borrows levels from a different character with the same name', async () => {
        mocks.profileList = [
            {
                characterID: 23,
                characterName: 'Ally',
                timestamp: 300,
                profile: {
                    characterSkills: [{ skillHrid: '/skills/magic', level: 95 }],
                    characterHouseRoomMap: { a: { houseRoomHrid: '/house_rooms/library', level: 6 } },
                },
            },
        ];
        const entry = {
            characterId: 42,
            name: 'Ally',
            hasLoadout: true,
            loadout: sharedLoadout(42),
        };

        const built = await buildPlayerDTOFromLoadout(entry);

        expect(built.levelsFrom).toBeNull();
        expect(built.dto.magicLevel).toBe(1);
        expect(built.dto.houseRooms).toEqual({});
        expect(built.dto.equipment['/equipment_types/main_hand'].hrid).toBe('/items/rippling_trident');
    });

    test('an id-less loadout can still use the named profile fallback', async () => {
        mocks.profileList = [allyProfile()];
        const entry = { name: 'Ally', hasLoadout: true, loadout: sharedLoadout(null) };

        const built = await buildPlayerDTOFromLoadout(entry);

        expect(built.levelsFrom).toBe('profile');
        expect(built.dto.magicLevel).toBe(95);
    });

    test('a trial session profile supplies a member evicted from the general 20-profile cache', async () => {
        mocks.profileList = Array.from({ length: 20 }, (_, index) => ({
            ...allyProfile(),
            characterID: `other-${index}`,
            characterName: `Other ${index}`,
        }));
        const captured = { ...allyProfile(), timestamp: 1234 };
        const entry = { characterId: 'ally', name: 'Ally', hasLoadout: true, loadout: sharedLoadout('ally') };

        const built = await buildPlayerDTOFromLoadout(entry, [captured]);

        expect(built.levelsFrom).toBe('profile');
        expect(built.dto.magicLevel).toBe(95);
        expect(built.dto.houseRooms).toEqual({ '/house_rooms/library': 6 });
        expect(built.dto.equipment['/equipment_types/main_hand'].enhancementLevel).toBe(10);
        expect(built.dto.equipment['/equipment_types/two_hand']).toBeUndefined();
        expect(built.profileCapturedAt).toBe(1234);
    });

    test('uses the newest matching profile across the session and general cache', async () => {
        mocks.profileList = [{ ...allyProfile(), timestamp: 200 }];
        const sessionProfile = {
            ...allyProfile(),
            timestamp: 100,
            profile: { characterSkills: [{ skillHrid: '/skills/magic', level: 110 }] },
        };
        const entry = { characterId: 'ally', name: 'Ally', hasLoadout: true, loadout: sharedLoadout('ally') };
        const older = await buildPlayerDTOFromLoadout(entry, [sessionProfile]);
        expect(older.dto.magicLevel).toBe(95);
        expect(older.profileCapturedAt).toBe(200);

        sessionProfile.timestamp = 300;
        const newer = await buildPlayerDTOFromLoadout(entry, [sessionProfile]);
        expect(newer.dto.magicLevel).toBe(110);
        expect(newer.profileCapturedAt).toBe(300);
    });
    test('an explicit loadout id never borrows a different same-name profile', async () => {
        mocks.profileList = [{ ...allyProfile(), characterID: 23, characterName: 'Ally' }];
        const entry = { characterId: '42', name: 'Ally', hasLoadout: true, loadout: sharedLoadout(42) };
        const built = await buildPlayerDTOFromLoadout(entry);
        expect(built.levelsFrom).toBeNull();
        expect(built.dto.magicLevel).toBe(1);
        expect(built.dto.equipment['/equipment_types/main_hand'].hrid).toBe('/items/rippling_trident');
    });
    test('a capture import uses only the provided dated profile, even when the general cache is newer', async () => {
        mocks.profileList = [{ ...allyProfile(), timestamp: 200 }];
        const profile = {
            ...allyProfile(),
            timestamp: 100,
            profile: { characterSkills: [{ skillHrid: '/skills/magic', level: 110 }] },
        };
        const entry = { characterId: 'ally', name: 'Ally', hasLoadout: true, loadout: sharedLoadout('ally') };
        const built = await buildPlayerDTOFromLoadout(entry, [profile], { onlyProvidedProfiles: true });
        expect(built.dto.magicLevel).toBe(110);
        expect(built.profileCapturedAt).toBe(100);
        expect(mocks.profileList[0].timestamp).toBe(200);
    });
});

const FORCE = {
    hrid: '/guild_buffs/force_combat',
    shrineHrid: '/guild_shrines/force',
    isCombat: true,
    buffs: [
        {
            typeHrid: '/buff_types/damage',
            ratioBoost: 0.003,
            ratioBoostLevelBonus: 0.003,
            flatBoost: 0,
            flatBoostLevelBonus: 0,
        },
    ],
    levelCosts: { 1: { guildTokenCost: 10, creditCosts: [] }, 2: { guildTokenCost: 20, creditCosts: [] } },
};

const SCHOLAR_SKILLING = {
    hrid: '/guild_buffs/scholar_skilling',
    shrineHrid: '/guild_shrines/scholar',
    isCombat: false,
    buffs: [
        {
            typeHrid: '/buff_types/wisdom',
            ratioBoost: 0,
            ratioBoostLevelBonus: 0,
            flatBoost: 0.005,
            flatBoostLevelBonus: 0.005,
        },
    ],
    levelCosts: { 1: {}, 2: {}, 3: {} },
};

beforeEach(() => {
    mocks.clientData = {
        guildBuffDetailMap: {
            '/guild_buffs/force_combat': FORCE,
            '/guild_buffs/scholar_skilling': SCHOLAR_SKILLING,
        },
        abilityDetailMap: {
            '/abilities/aura': { isSpecialAbility: true },
            '/abilities/cleave': {},
            '/abilities/toughness': {},
            '/abilities/fireball': {},
        },
        itemDetailMap: {},
    };
    mocks.guildBuffLevels = {};
    mocks.guildBuildingLevels = {};
    mocks.characterData = null;
    mocks.equippedAbilities = [];
    mocks.equipment = new Map();
    mocks.shrineCapturedAt = null;
    mocks.shrineHydrated = false;
    mocks.personalActionTypeBuffsMap = null;
});

describe('guild shrine buff synthesis', () => {
    test('reads the detail map, and survives data not having arrived', () => {
        expect(Object.keys(getGuildBuffDetailMap())).toHaveLength(2);
        mocks.clientData = null;
        expect(getGuildBuffDetailMap()).toEqual({});
    });

    test('max level comes from the level cost table', () => {
        expect(guildBuffMaxLevel(FORCE)).toBe(2);
        expect(guildBuffMaxLevel(SCHOLAR_SKILLING)).toBe(3);
        expect(guildBuffMaxLevel(undefined)).toBe(0);
    });

    test('a level resolves to base + (level − 1) × bonus', () => {
        expect(synthesizeGuildBuffs(FORCE, 1)[0].ratioBoost).toBeCloseTo(0.003, 10);
        expect(synthesizeGuildBuffs(FORCE, 7)[0].ratioBoost).toBeCloseTo(0.021, 10);
        expect(synthesizeGuildBuffs(SCHOLAR_SKILLING, 20)[0].flatBoost).toBeCloseTo(0.1, 10);
    });

    test('level bonuses are zeroed, so a reader that applies them cannot double-count', () => {
        const [buff] = synthesizeGuildBuffs(FORCE, 5);
        expect(buff.ratioBoostLevelBonus).toBe(0);
        expect(buff.flatBoostLevelBonus).toBe(0);
        expect(buff.duration).toBe(0);
    });

    test('level 0 grants nothing at all', () => {
        expect(synthesizeGuildBuffs(FORCE, 0)).toEqual([]);
        expect(synthesizeGuildBuffs(null, 5)).toEqual([]);
    });

    describe('buildGuildBuffsFromLevels — a shared profile guildBuffLevelMap', () => {
        test('keeps every level and synthesizes only the combat shrines', () => {
            const { guildShrineLevels, guildCombatBuffs } = buildGuildBuffsFromLevels({
                '/guild_buffs/force_combat': 2,
                '/guild_buffs/scholar_skilling': 3,
            });

            // Both levels are kept (the editor shows them)…
            expect(guildShrineLevels).toEqual({
                '/guild_buffs/force_combat': 2,
                '/guild_buffs/scholar_skilling': 3,
            });
            // …but only the combat shrine becomes a combat buff.
            expect(guildCombatBuffs).toHaveLength(1);
            expect(guildCombatBuffs[0].typeHrid).toBe('/buff_types/damage');
            expect(guildCombatBuffs[0].ratioBoost).toBeCloseTo(0.006, 10); // 0.003 + (2−1)×0.003
        });

        test('a zero level is kept in the map but grants no buff', () => {
            const { guildShrineLevels, guildCombatBuffs } = buildGuildBuffsFromLevels({
                '/guild_buffs/force_combat': 0,
            });
            expect(guildShrineLevels).toEqual({ '/guild_buffs/force_combat': 0 });
            expect(guildCombatBuffs).toEqual([]);
        });

        test('a missing or empty map is empty, not a crash', () => {
            expect(buildGuildBuffsFromLevels(null)).toEqual({ guildShrineLevels: {}, guildCombatBuffs: [] });
            expect(buildGuildBuffsFromLevels({})).toEqual({ guildShrineLevels: {}, guildCombatBuffs: [] });
        });
    });

    test('applying a level replaces that shrine and leaves the rest of the array alone', () => {
        const current = [
            { typeHrid: '/buff_types/damage', ratioBoost: 0.009, flatBoost: 0 },
            { typeHrid: '/buff_types/attack_speed', ratioBoost: 0.02, flatBoost: 0 },
        ];
        const updated = applyGuildBuffLevel(current, FORCE, 4);

        expect(updated.find((b) => b.typeHrid === '/buff_types/attack_speed')).toEqual(current[1]);
        expect(updated.filter((b) => b.typeHrid === '/buff_types/damage')).toHaveLength(1);
        expect(updated.find((b) => b.typeHrid === '/buff_types/damage').ratioBoost).toBeCloseTo(0.012, 10);
        // The caller's array is theirs
        expect(current[0].ratioBoost).toBe(0.009);
    });

    test('applying to a shrine that grants nothing yet adds it', () => {
        expect(applyGuildBuffLevel([], FORCE, 1)).toHaveLength(1);
        expect(applyGuildBuffLevel([], FORCE, 0)).toEqual([]);
    });

    test('shrine levels are read for every buff, unpurchased ones included', () => {
        mocks.guildBuffLevels = { '/guild_buffs/force_combat': 6 };
        expect(readGuildShrineLevels()).toEqual({
            '/guild_buffs/force_combat': 6,
            '/guild_buffs/scholar_skilling': 0,
        });
    });

    test('the snapshot says how old the reading is, without changing the levels', () => {
        mocks.guildBuffLevels = { '/guild_buffs/force_combat': 6 };
        mocks.shrineCapturedAt = 1_700_000_000_000;
        mocks.shrineHydrated = true;

        const snapshot = readGuildShrineSnapshot();
        expect(snapshot.levels).toEqual(readGuildShrineLevels());
        expect(snapshot.capturedAt).toBe(1_700_000_000_000);
        expect(snapshot.hydrated).toBe(true);
    });

    test('the caps are the guild’s built levels, not the character’s purchased ones', () => {
        mocks.guildBuffLevels = { '/guild_buffs/force_combat': 3 };
        mocks.guildBuildingLevels = { '/guild_shrines/force': 9 };

        expect(readGuildShrineCaps()).toEqual({
            '/guild_buffs/force_combat': 9,
            // Built nothing: a real ceiling of zero, because the map did arrive
            '/guild_buffs/scholar_skilling': 0,
        });
    });

    test('a shrine map that never arrived caps nothing rather than capping at zero', () => {
        mocks.guildBuffLevels = { '/guild_buffs/force_combat': 3 };

        expect(readGuildShrineCaps()).toEqual({
            '/guild_buffs/force_combat': null,
            '/guild_buffs/scholar_skilling': null,
        });
    });
});

describe('buildPlayerDTOFromProfile — a shared profile has no resolved achievement buffs', () => {
    test('offers the manual achievement buff catalog, defaulted off', () => {
        const dto = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: { characterSkills: [], wearableItemMap: {} },
        });

        expect(dto.achievementBuffsManual).toBe(true);
        expect(dto.achievementCombatBuffs.map((b) => b.typeHrid)).toEqual([
            '/buff_types/damage',
            '/buff_types/wisdom',
            '/buff_types/rare_find',
        ]);
        // All three start excluded — a shared profile does not say which the
        // subject actually has, so nothing is silently applied.
        expect(dto.achievementBuffsOff).toEqual(
            expect.arrayContaining(['/buff_types/damage', '/buff_types/wisdom', '/buff_types/rare_find'])
        );
        expect(dto.achievementBuffsOff).toHaveLength(3);
    });

    test('a profile with no guildBuffLevelMap leaves no level map, so no invented Lv0 shrine rows', () => {
        const dto = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: { characterSkills: [], wearableItemMap: {} },
        });

        expect(dto.guildShrineLevels).toBeUndefined();
        expect(dto.guildCombatBuffs).toEqual([]);
    });

    test("the profile's character and guild ids ride on the DTO, so a guild-mate can be told from a stranger", () => {
        const dto = buildPlayerDTOFromProfile({
            characterID: 900201,
            profile: { characterSkills: [], wearableItemMap: {}, guildId: 899 },
        });

        expect(dto.characterID).toBe(900201);
        expect(dto.guildId).toBe(899);
        const bare = buildPlayerDTOFromProfile({ profile: { characterSkills: [], wearableItemMap: {} } });
        expect(bare.characterID).toBeUndefined();
        expect(bare.guildId).toBeUndefined();
    });

    test('a profile that does carry the map keeps its levels', () => {
        const dto = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: {
                characterSkills: [],
                wearableItemMap: {},
                guildBuffLevelMap: { '/guild_buffs/force_combat': 2 },
            },
        });

        expect(dto.guildShrineLevels).toEqual({ '/guild_buffs/force_combat': 2 });
    });

    test('missing profile data or client data yields null, not a throw', () => {
        expect(buildPlayerDTOFromProfile(null)).toBeNull();
        expect(buildPlayerDTOFromProfile({})).toBeNull();

        mocks.clientData = null;
        expect(buildPlayerDTOFromProfile({ profile: {} })).toBeNull();
    });
});

describe('buildPlayerDTOFromProfile — a shared profile with a completed achievement tier', () => {
    const ACHIEVEMENT_DETAIL_MAP = {
        '/achievements/novice_1': { tierHrid: '/achievement_tiers/novice' },
        '/achievements/novice_2': { tierHrid: '/achievement_tiers/novice' },
        '/achievements/veteran_1': { tierHrid: '/achievement_tiers/veteran' },
        '/achievements/elite_1': { tierHrid: '/achievement_tiers/elite' },
        '/achievements/elite_2': { tierHrid: '/achievement_tiers/elite' },
    };

    test('pre-checks the buffs earned by a fully completed tier, leaves the rest off', () => {
        mocks.clientData.achievementDetailMap = ACHIEVEMENT_DETAIL_MAP;

        const dto = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: {
                characterSkills: [],
                wearableItemMap: {},
                characterAchievements: [
                    { achievementHrid: '/achievements/novice_1', isCompleted: true },
                    { achievementHrid: '/achievements/novice_2', isCompleted: true },
                    { achievementHrid: '/achievements/veteran_1', isCompleted: false },
                ],
            },
        });

        expect(dto.achievementBuffsDerived).toBe(true);
        expect(dto.achievementBuffsManual).toBe(false);
        expect(dto.achievementCombatBuffs.map((b) => b.typeHrid)).toEqual([
            '/buff_types/damage',
            '/buff_types/wisdom',
            '/buff_types/rare_find',
        ]);
        // Novice (wisdom) is complete and pre-checked; veteran (rare find) and
        // elite (damage) are not, so they stay off.
        expect(dto.achievementBuffsOff).toEqual(
            expect.arrayContaining(['/buff_types/damage', '/buff_types/rare_find'])
        );
        expect(dto.achievementBuffsOff).not.toContain('/buff_types/wisdom');
    });

    test('a profile without characterAchievements falls back to the manual, unchecked catalog', () => {
        mocks.clientData.achievementDetailMap = ACHIEVEMENT_DETAIL_MAP;

        const dto = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: { characterSkills: [], wearableItemMap: {} },
        });

        expect(dto.achievementBuffsManual).toBe(true);
        expect(dto.achievementBuffsDerived).toBe(false);
        expect(dto.achievementBuffsOff).toHaveLength(3);
    });

    test('characterAchievements present but no achievementDetailMap loaded also falls back to manual', () => {
        const dto = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: {
                characterSkills: [],
                wearableItemMap: {},
                characterAchievements: [{ achievementHrid: '/achievements/novice_1', isCompleted: true }],
            },
        });

        expect(dto.achievementBuffsManual).toBe(true);
        expect(dto.achievementBuffsDerived).toBe(false);
        expect(dto.achievementBuffsOff).toHaveLength(3);
    });
});

/**
 * The player DTO's equipped kit.
 *
 * The sim used to read `characterData.combatUnit.combatAbilities` directly,
 * which is the field login writes once and nothing updated afterwards. Reading
 * it is what made a post-labyrinth sim run the kit from hours earlier, so the
 * DTO now goes through the data-manager getter that every ability message feeds.
 */
describe('the abilities a player DTO carries', () => {
    beforeEach(() => {
        mocks.characterData = {
            characterSkills: [],
            // Deliberately stale: this is the login-time kit the lab moved past
            combatUnit: {
                combatAbilities: [
                    { abilityHrid: '/abilities/aura', slotNumber: 1, level: 10 },
                    { abilityHrid: '/abilities/fireball', slotNumber: 2, level: 8 },
                ],
            },
        };
    });

    test('come from the live kit, not the stale field beside it', () => {
        mocks.equippedAbilities = [
            { abilityHrid: '/abilities/aura', slotNumber: 1, level: 10 },
            { abilityHrid: '/abilities/cleave', slotNumber: 2, level: 12 },
            { abilityHrid: '/abilities/toughness', slotNumber: 3, level: 11 },
        ];

        const dto = buildPlayerDTO();

        expect(dto.abilities[0]).toMatchObject({ hrid: '/abilities/aura' });
        expect(
            dto.abilities
                .slice(1)
                .filter(Boolean)
                .map((a) => a.hrid)
        ).toEqual(['/abilities/cleave', '/abilities/toughness']);
        expect(dto.abilities.some((a) => a?.hrid === '/abilities/fireball')).toBe(false);
    });

    test('always fill five slots, special first', () => {
        mocks.equippedAbilities = [{ abilityHrid: '/abilities/cleave', slotNumber: 2, level: 1 }];

        const dto = buildPlayerDTO();
        expect(dto.abilities).toHaveLength(5);
        expect(dto.abilities[0]).toBeNull();
        expect(dto.abilities[1].hrid).toBe('/abilities/cleave');
    });
});

describe('the scrolls a player DTO starts from', () => {
    beforeEach(() => {
        mocks.characterData = { characterSkills: [] };
    });

    test('are the combat scrolls the player has active', () => {
        mocks.personalActionTypeBuffsMap = {
            '/action_types/combat': [
                { typeHrid: '/buff_types/damage', ratioBoost: 0.08 },
                { typeHrid: '/buff_types/wisdom', flatBoost: 0.2 },
                // A non-combat-scroll buff on the combat map is not carried in
                { typeHrid: '/buff_types/gourmet', flatBoost: 0.16 },
            ],
        };

        expect(buildPlayerDTO().scrollBuffs).toEqual(['/buff_types/damage', '/buff_types/wisdom']);
    });

    test('are empty when the player carries none', () => {
        mocks.personalActionTypeBuffsMap = { '/action_types/combat': [] };
        expect(buildPlayerDTO().scrollBuffs).toEqual([]);
    });

    test('are empty when the game never sent a scroll map', () => {
        mocks.personalActionTypeBuffsMap = null;
        expect(buildPlayerDTO().scrollBuffs).toEqual([]);
    });
});

/**
 * Moo Pass is the current character's own subscription, so it travels on that
 * character's DTO alone. A party member's is not visible and reads as none.
 */
describe('the Moo Pass a player DTO carries', () => {
    beforeEach(() => {
        mocks.clientData = { itemDetailMap: {}, abilityDetailMap: {} };
        mocks.characterData = { characterSkills: [] };
    });

    afterEach(() => {
        mocks.mooPassBuffs = [];
    });

    test("is the current character's own", () => {
        mocks.mooPassBuffs = [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.05 }];
        expect(buildPlayerDTO().mooPass).toBe(true);

        mocks.mooPassBuffs = [];
        expect(buildPlayerDTO().mooPass).toBe(false);
    });

    test("is none for a party member, whatever the current character's", () => {
        mocks.mooPassBuffs = [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.05 }];
        const member = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: { characterSkills: [], wearableItemMap: {} },
        });
        expect(member.mooPass).toBe(false);
    });
});

/**
 * The sim worker cannot ask the game which monster is your task, so the DTO
 * has to carry it. The engine then pays `taskDamage` per encounter instead of
 * crediting it against a whole zone or against none of it.
 */
describe('the combat tasks a player DTO carries', () => {
    beforeEach(() => {
        mocks.characterData = { characterSkills: [] };
        mocks.personalActionTypeBuffsMap = null;
    });

    test('are the monsters the character is currently tasked with', () => {
        mocks.taskMonsters = ['/monsters/jungle_sprite', '/monsters/myconid'];

        expect(buildPlayerDTO().taskMonsterHrids).toEqual(['/monsters/jungle_sprite', '/monsters/myconid']);
    });

    test('are empty when nothing on the board is a combat task', () => {
        mocks.taskMonsters = [];

        expect(buildPlayerDTO().taskMonsterHrids).toEqual([]);
    });

    test('and carry the kills each one still wants, so the bonus can end', () => {
        mocks.taskMonsters = ['/monsters/jungle_sprite'];
        mocks.taskMonsterRemaining = { '/monsters/jungle_sprite': 175 };

        expect(buildPlayerDTO().taskMonsterRemaining).toEqual({ '/monsters/jungle_sprite': 175 });
    });
});

describe('taxedDropValue', () => {
    // The suite's global setup mocks the marketplace-patch gate on, so MARKET_TAX is 5%.
    test('nets the market tax off an ordinary drop', () => {
        expect(taxedDropValue('/items/cheese', 1000)).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
    });

    test('taxes a cowbell bag at its own higher rate', () => {
        expect(taxedDropValue('/items/bag_of_10_cowbells', 1000)).toBeCloseTo(1000 * (1 - COWBELL_BAG_TAX), 9);
        expect(COWBELL_BAG_TAX).toBeGreaterThan(MARKET_TAX);
    });

    test('leaves coin whole — it is not sold', () => {
        expect(taxedDropValue('/items/coin', 1)).toBe(1);
    });

    test('passes a zero straight through, so an EV fallback still runs and is not re-taxed', () => {
        expect(taxedDropValue('/items/cheese', 0)).toBe(0);
    });
});

/**
 * A DTO built without the client's item sheet is not a player: `itemDetailMap`
 * falls back to `{}`, every equipped piece is dropped for want of a definition,
 * and what comes back describes a naked character. Callers all handle null, and
 * none of them can spot a silently unequipped one — so this reports the absence
 * rather than inventing a player.
 */
describe('a player DTO without the game data', () => {
    test('is null, not an unequipped character', () => {
        mocks.characterData = { characterSkills: [] };
        mocks.clientData = null;

        expect(buildPlayerDTO()).toBeNull();
    });

    test('is still built when the data is there', () => {
        mocks.characterData = { characterSkills: [] };
        mocks.clientData = { itemDetailMap: {}, abilityDetailMap: {} };

        expect(buildPlayerDTO()).not.toBeNull();
    });
});

/**
 * A gearless player with a raised level in any of the seven combat skills is
 * a real build, not a blank slot to discard.
 *
 * The "is this player actually blank" check used to look at only stamina and
 * attack, so a gearless build raised in any of the other five (a mage
 * leveled purely in magic/intelligence/defense, say) round-tripped through
 * Export and then silently vanished on the next Import — indistinguishable
 * from a genuinely empty slot.
 */
describe('a gearless player with any raised combat level is not treated as blank', () => {
    beforeEach(() => {
        mocks.clientData = { itemDetailMap: {}, abilityDetailMap: {} };
    });

    test.each([
        ['intelligenceLevel', 'intelligenceLevel'],
        ['meleeLevel', 'meleeLevel'],
        ['defenseLevel', 'defenseLevel'],
        ['rangedLevel', 'rangedLevel'],
        ['magicLevel', 'magicLevel'],
    ])('a raised %s alone keeps the player, with no gear at all', (_label, key) => {
        const payload = JSON.stringify({
            player: { attackLevel: 1, staminaLevel: 1, [key]: 50, equipment: [] },
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players).toHaveLength(1);
        expect(result.players[0][key]).toBe(50);
    });

    test('an import without an Intelligence level is marked unknown; one that carries it is not', () => {
        const without = parseShykaiImport(
            JSON.stringify({ player: { attackLevel: 1, meleeLevel: 90, equipment: [] } })
        );
        expect(without.players[0].intelligenceLevel).toBe(1);
        expect(without.players[0].intelligenceUnknown).toBe(true);

        const withInt = parseShykaiImport(
            JSON.stringify({ player: { attackLevel: 1, meleeLevel: 90, intelligenceLevel: 60, equipment: [] } })
        );
        expect(withInt.players[0].intelligenceLevel).toBe(60);
        expect(withInt.players[0].intelligenceUnknown).toBeUndefined();
    });

    test('every combat level an import leaves out is listed as unknown, so no level gate reads its stand-in 1', () => {
        const partial = parseShykaiImport(
            JSON.stringify({ player: { attackLevel: 1, meleeLevel: 90, rangedLevel: 95, equipment: [] } })
        );
        expect(partial.players[0].rangedLevel).toBe(95);
        expect(partial.players[0].defenseLevel).toBe(1);
        expect(partial.players[0].unknownLevels).toEqual([
            'staminaLevel',
            'intelligenceLevel',
            'defenseLevel',
            'magicLevel',
        ]);
        const full = parseShykaiImport(
            JSON.stringify({
                player: {
                    staminaLevel: 90,
                    intelligenceLevel: 90,
                    attackLevel: 90,
                    meleeLevel: 90,
                    defenseLevel: 90,
                    rangedLevel: 90,
                    magicLevel: 90,
                    equipment: [],
                },
            })
        );
        expect(full.players[0].unknownLevels).toBeUndefined();
    });

    test('a genuinely blank player (every level at 1, no equipment) is still dropped', () => {
        const payload = JSON.stringify({ player: { attackLevel: 1, staminaLevel: 1, equipment: [] } });

        expect(parseShykaiImport(payload)).toBeNull();
    });

    test('a multi-slot paste names each damaged slot and keeps the others', () => {
        const slot = JSON.stringify({ player: { name: 'Pal', staminaLevel: 50 } });
        const result = parseShykaiImport(JSON.stringify({ 1: '{"player":', 2: slot, 3: 'null' }));

        expect(result.names).toEqual(['Pal']);
        expect(result.notes.map((note) => [note.slot, note.damaged, note.text])).toEqual([
            [1, true, 'Slot 1 could not be read and was left out'],
            [3, true, 'Slot 3 could not be read and was left out'],
        ]);
    });

    test('a multi-slot paste keeps a gearless, magic-only player alongside a normal one', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({ player: { attackLevel: 80, equipment: [] } }),
            2: JSON.stringify({ player: { attackLevel: 1, staminaLevel: 1, magicLevel: 90, equipment: [] } }),
        });

        const result = parseShykaiImport(payload);

        expect(result.players).toHaveLength(2);
        expect(result.players.map((p) => p.hrid)).toEqual(['player1', 'player2']);
        expect(result.players[1].magicLevel).toBe(90);
    });
});

/**
 * A level-1, gearless player is not necessarily a blank slot either: a fresh
 * character can have abilities, food/drinks, house rooms, guild shrines,
 * achievement buffs or scroll buffs configured before their combat levels
 * move at all, and the blank check used to look at only levels and
 * equipment — dropping a slot like that and silently discarding everything
 * else the export carried for them.
 */
describe('a level-1 gearless player is not blank when the export carries other setup', () => {
    beforeEach(() => {
        mocks.clientData = { itemDetailMap: {}, abilityDetailMap: {} };
    });

    test('abilities alone keep the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                abilities: [{ abilityHrid: '/abilities/fireball', level: 1 }],
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players).toHaveLength(1);
        expect(result.players[0].abilities.some((a) => a?.hrid === '/abilities/fireball')).toBe(true);
    });

    test('combat food alone keeps the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                food: { '/action_types/combat': [{ itemHrid: '/items/apple' }] },
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players[0].food.some((f) => f?.hrid === '/items/apple')).toBe(true);
    });

    test('combat drinks alone keep the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                drinks: { '/action_types/combat': [{ itemHrid: '/items/tea' }] },
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players[0].drinks.some((d) => d?.hrid === '/items/tea')).toBe(true);
    });

    test('a house room above level 0 alone keeps the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                houseRooms: { dojoRoom: 3 },
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players[0].houseRooms).toEqual({ dojoRoom: 3 });
    });

    test('a guild shrine level above 0 alone keeps the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                guildCombatBuffLevels: { force: 5 },
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players).toHaveLength(1);
    });

    test('achievement combat buffs alone keep the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                achievementCombatBuffs: [{ typeHrid: '/buff_types/damage', ratioBoost: 0.02 }],
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players).toHaveLength(1);
    });

    test('completed achievements alone keep the player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                achievements: { '/achievements/some_feat': true },
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players).toHaveLength(1);
    });

    test('scroll buffs alone keep the player', () => {
        // /buff_types/damage is one of the real combat scroll buff types
        // (see utils/combat-scroll-buffs.js); the import filters against that
        // known list, so a made-up type would be silently dropped here too.
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                scrollBuffs: ['/buff_types/damage'],
            }),
        });

        const result = parseShykaiImport(payload);

        expect(result).not.toBeNull();
        expect(result.players).toHaveLength(1);
        expect(result.players[0].scrollBuffs).toContain('/buff_types/damage');
    });

    test('a truly empty slot (level 1, no gear, no other setup) is still dropped', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                abilities: [null, null],
                food: { '/action_types/combat': [null, null, null] },
                drinks: { '/action_types/combat': [null, null, null] },
                houseRooms: { dojoRoom: 0 },
                guildCombatBuffLevels: { force: 0 },
                achievements: {},
                scrollBuffs: [],
            }),
        });

        expect(parseShykaiImport(payload)).toBeNull();
    });
});

/**
 * A Shykai import must land its equipment on the same keys the engine reads.
 *
 * The exported format (and the game's raw data) carries each piece under an
 * `itemLocationHrid` like `/item_locations/head`, but the engine's Player keys
 * its equipment slots by `equipmentDetail.type` — `/equipment_types/head`. The
 * `updateCombatDetails` weapon/charm/pouch reads are by exact key, so a piece
 * filed under the location prefix is invisible to them: the weapon's style,
 * damage type and attack interval fall back to unarmed, the charm's focus is
 * lost, and the pouch's extra food/drink slots vanish. This is the one build
 * path that used to diverge — `buildPlayerDTO`/`buildPartyMemberDTO` both key by
 * `equipmentDetail.type` already.
 *
 * (TLA-045) An item missing from `itemDetailMap` used to fall back to translating the raw
 * `itemLocationHrid` prefix into a guessed `/equipment_types/*` key. That guess is not
 * authoritative — the live/self build path already treats an unresolvable item as absent
 * rather than invent a slot for it — so the import path must fail closed the same way: skip
 * the item and warn, never derive a slot from the location string.
 */
describe('the equipment a Shykai import carries', () => {
    beforeEach(() => {
        mocks.clientData = {
            itemDetailMap: {
                '/items/helm': { equipmentDetail: { type: '/equipment_types/head' } },
                '/items/sword': { equipmentDetail: { type: '/equipment_types/main_hand' } },
            },
            abilityDetailMap: {},
        };
    });

    test('is keyed by equipment type, not by item location', () => {
        const payload = JSON.stringify({
            player: {
                attackLevel: 50,
                equipment: [
                    { itemLocationHrid: '/item_locations/head', itemHrid: '/items/helm', enhancementLevel: 3 },
                    { itemLocationHrid: '/item_locations/main_hand', itemHrid: '/items/sword', enhancementLevel: 5 },
                ],
            },
        });

        const result = parseShykaiImport(payload);
        expect(result).not.toBeNull();
        const dto = result.players[0];
        expect(Object.keys(dto.equipment).sort()).toEqual(['/equipment_types/head', '/equipment_types/main_hand']);
        expect(dto.equipment['/equipment_types/head']).toEqual({ hrid: '/items/helm', enhancementLevel: 3 });
        expect(dto.equipment['/equipment_types/main_hand']).toEqual({ hrid: '/items/sword', enhancementLevel: 5 });
    });

    test('TLA-045: skips (and warns about) an item missing from itemDetailMap instead of guessing its slot', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const payload = JSON.stringify({
            player: {
                attackLevel: 50,
                equipment: [
                    { itemLocationHrid: '/item_locations/head', itemHrid: '/items/helm', enhancementLevel: 3 },
                    { itemLocationHrid: '/item_locations/back', itemHrid: '/items/unknown_cape' },
                ],
            },
        });

        const dto = parseShykaiImport(payload).players[0];

        expect(dto.equipment['/equipment_types/back']).toBeUndefined();
        expect(dto.equipment['/item_locations/back']).toBeUndefined();
        expect(Object.keys(dto.equipment)).toEqual(['/equipment_types/head']);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('/items/unknown_cape'));

        warnSpy.mockRestore();
    });
    test('TLA-045: a skipped piece is reported to the caller, not just the console', () => {
        // A console warning is not a user interface. A dropped main hand simply reads
        // as a character who fights unarmed, so the parse has to hand the skip back
        // for the editor to show.
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const payload = JSON.stringify({
            player: {
                attackLevel: 50,
                equipment: [
                    { itemLocationHrid: '/item_locations/head', itemHrid: '/items/helm', enhancementLevel: 3 },
                    { itemLocationHrid: '/item_locations/two_hand', itemHrid: '/items/unknown_blade' },
                ],
            },
        });

        const result = parseShykaiImport(payload);

        expect(result.players[0].equipment['/equipment_types/two_hand']).toBeUndefined();
        expect(result.skipped).toEqual([
            {
                slot: 1,
                itemHrid: '/items/unknown_blade',
                itemName: '/items/unknown_blade',
                itemLocationHrid: '/item_locations/two_hand',
            },
        ]);

        warnSpy.mockRestore();
    });

    test('nothing is reported skipped when every piece resolves', () => {
        const payload = JSON.stringify({
            player: {
                attackLevel: 50,
                equipment: [{ itemLocationHrid: '/item_locations/head', itemHrid: '/items/helm' }],
            },
        });

        expect(parseShykaiImport(payload).skipped).toEqual([]);
    });
});

/**
 * Guild shrines an import brings with it.
 *
 * Szerra's fork of the export carries `guildCombatBuffLevels`, keyed by the tail
 * of the shrine hrid; everything on this side is keyed by guild-buff hrid. The
 * field was read by nobody, so an imported character fought with every shrine
 * switched off no matter what their guild had bought.
 */
describe('the guild shrines a Shykai import carries', () => {
    beforeEach(() => {
        mocks.clientData = {
            itemDetailMap: {},
            abilityDetailMap: {},
            guildBuffDetailMap: {
                '/guild_buffs/force_combat': FORCE,
                '/guild_buffs/scholar_skilling': SCHOLAR_SKILLING,
            },
        };
    });

    test('become levels and synthesized combat buffs', () => {
        const payload = JSON.stringify({
            player: { attackLevel: 50, equipment: [] },
            guildCombatBuffLevels: { force: 2, tempo: 0 },
        });

        const dto = parseShykaiImport(payload).players[0];
        expect(dto.guildShrineLevels).toEqual({ '/guild_buffs/force_combat': 2 });
        expect(dto.guildCombatBuffs).toHaveLength(1);
        expect(dto.guildCombatBuffs[0].typeHrid).toBe('/buff_types/damage');
        expect(dto.guildCombatBuffs[0].ratioBoost).toBeCloseTo(0.006);
    });

    test("Shykai's own guildBuffs block (full hrid keys) is read too, and skilling shrines are ignored", () => {
        const payload = JSON.stringify({
            player: { attackLevel: 50, equipment: [] },
            guildBuffs: { '/guild_buffs/force_combat': 2, '/guild_buffs/scholar_skilling': 6 },
        });

        const dto = parseShykaiImport(payload).players[0];
        expect(dto.guildShrineLevels).toEqual({ '/guild_buffs/force_combat': 2 });
        expect(dto.guildCombatBuffs[0].ratioBoost).toBeCloseTo(0.006);
    });

    test('a slot carrying only guildBuffs is kept as a player', () => {
        const payload = JSON.stringify({
            1: JSON.stringify({
                player: { attackLevel: 1, staminaLevel: 1, equipment: [] },
                guildBuffs: { '/guild_buffs/force_combat': 3 },
            }),
        });

        expect(parseShykaiImport(payload).players).toHaveLength(1);
    });

    test('an export without the field leaves no level map at all', () => {
        const payload = JSON.stringify({ player: { attackLevel: 50, equipment: [] } });

        const dto = parseShykaiImport(payload).players[0];
        // Not `{}`: the upgrade advisor reads a missing map as an unknown guild
        // and an empty one as a guildless character
        expect(dto.guildShrineLevels).toBeUndefined();
    });
});

describe('getCurrentCombatZone picks the running action, not the first in the array', () => {
    test('a requeued repeat in front does not mask the lower-ordinal running dungeon', () => {
        // The queue that mis-stamped a dungeon recording as Sorcerer's Tower:
        // the long-running repeat sits first with the highest ordinal, the
        // dungeon actually running has a lower ordinal.
        mocks.clientData.actionDetailMap = {
            '/actions/combat/sorcerers_tower': { combatZoneInfo: { isDungeon: false } },
            '/actions/combat/chimerical_den': { combatZoneInfo: { isDungeon: true } },
        };
        mocks.characterData = {
            characterActions: [
                {
                    actionHrid: '/actions/combat/sorcerers_tower',
                    isDone: false,
                    ordinal: 8589934588,
                    difficultyTier: 0,
                },
                { actionHrid: '/actions/combat/chimerical_den', isDone: false, ordinal: 8589934587, difficultyTier: 2 },
            ],
        };

        expect(getCurrentCombatZone()).toEqual({
            zoneHrid: '/actions/combat/chimerical_den',
            difficultyTier: 2,
            isDungeon: true,
        });
    });

    test('a finished action can still name the zone the instant combat ends', () => {
        mocks.clientData.actionDetailMap = {
            '/actions/combat/chimerical_den': { combatZoneInfo: { isDungeon: true } },
        };
        mocks.characterData = {
            characterActions: [
                { actionHrid: '/actions/combat/chimerical_den', isDone: true, ordinal: 0, difficultyTier: 1 },
            ],
        };

        expect(getCurrentCombatZone()).toEqual({
            zoneHrid: '/actions/combat/chimerical_den',
            difficultyTier: 1,
            isDungeon: true,
        });
    });

    test('no combat action at all returns null', () => {
        mocks.characterData = {
            characterActions: [{ actionHrid: '/actions/foraging/something', isDone: false, ordinal: 0 }],
        };
        expect(getCurrentCombatZone()).toBeNull();
    });
});

describe('getLabyrinthMonsters orders by the labyrinth panel, not by name', () => {
    // The panel order, checked live against the Labyrinth panel's DOM and
    // against chatIconDetailMap's own sortIndex (471-480).
    const PANEL_ORDER = [
        'Shadow Archer',
        'Pyre Hunter',
        'Frost Sniper',
        'Siren',
        'Salamander',
        'Dryad',
        'Giant Scorpion',
        'Giant Mantis',
        'Cyclops',
        'Mimic',
    ];

    function monsterEntry(name) {
        // hrid namespace deliberately does not match the chat icon's namespace,
        // exercising the by-name match rather than a by-hrid one.
        return {
            hrid: `/combat_monsters/${name.toLowerCase().replace(/ /g, '_')}`,
            name,
            isLabyrinthMonster: true,
        };
    }

    function chatIconEntry(name, sortIndex) {
        return { hrid: `/chat_icons/${name.toLowerCase().replace(/ /g, '_')}`, name, sortIndex };
    }

    beforeEach(() => {
        mocks.clientData.combatMonsterDetailMap = Object.fromEntries(
            PANEL_ORDER.map((name) => [monsterEntry(name).hrid, monsterEntry(name)])
        );
        mocks.clientData.chatIconDetailMap = Object.fromEntries(
            PANEL_ORDER.map((name, i) => [chatIconEntry(name, 471 + i).hrid, chatIconEntry(name, 471 + i)])
        );
    });

    test('the ten rooms come out in the panel order, not alphabetically', () => {
        expect(getLabyrinthMonsters().map((m) => m.name)).toEqual(PANEL_ORDER);
    });

    test('a non-labyrinth monster in the map is excluded', () => {
        mocks.clientData.combatMonsterDetailMap['/combat_monsters/rat'] = {
            hrid: '/combat_monsters/rat',
            name: 'Rat',
            isLabyrinthMonster: false,
        };
        expect(getLabyrinthMonsters().map((m) => m.name)).not.toContain('Rat');
    });

    test('a room with no chat-icon entry sorts after every ordered room, alphabetically among the other unknowns', () => {
        mocks.clientData.combatMonsterDetailMap['/combat_monsters/zeta_beast'] = {
            hrid: '/combat_monsters/zeta_beast',
            name: 'Zeta Beast',
            isLabyrinthMonster: true,
        };
        mocks.clientData.combatMonsterDetailMap['/combat_monsters/apex_worm'] = {
            hrid: '/combat_monsters/apex_worm',
            name: 'Apex Worm',
            isLabyrinthMonster: true,
        };

        expect(getLabyrinthMonsters().map((m) => m.name)).toEqual([...PANEL_ORDER, 'Apex Worm', 'Zeta Beast']);
    });

    test('an empty labyrinth monster map returns an empty list', () => {
        mocks.clientData.combatMonsterDetailMap = {};
        expect(getLabyrinthMonsters()).toEqual([]);
    });

    test('no client data at all returns an empty list', () => {
        mocks.clientData = null;
        expect(getLabyrinthMonsters()).toEqual([]);
    });
});

/**
 * The Configure tab's Export button feeds `buildShykaiExportPlayer`'s output
 * straight into `parseShykaiImport` — a round trip that must reproduce the
 * player it started from. An earlier export (real game history, see
 * `combat-sim-export.js`) silently dropped `guildCombatBuffLevels`; this guards
 * every field the editor's own Export/Import can carry, not just that one.
 */
describe('buildShykaiExportPlayer round trips through parseShykaiImport', () => {
    beforeEach(() => {
        mocks.clientData = {
            itemDetailMap: {
                '/items/helm': { equipmentDetail: { type: '/equipment_types/head' } },
                '/items/sword': { equipmentDetail: { type: '/equipment_types/main_hand' } },
            },
            abilityDetailMap: {},
            guildBuffDetailMap: {
                '/guild_buffs/force_combat': FORCE,
                '/guild_buffs/scholar_skilling': SCHOLAR_SKILLING,
            },
        };
    });

    function fullDTO() {
        return {
            hrid: 'player1',
            attackLevel: 80,
            magicLevel: 1,
            meleeLevel: 1,
            rangedLevel: 1,
            defenseLevel: 60,
            staminaLevel: 90,
            intelligenceLevel: 1,
            equipment: {
                '/equipment_types/head': { hrid: '/items/helm', enhancementLevel: 4 },
                '/equipment_types/main_hand': { hrid: '/items/sword', enhancementLevel: 6 },
            },
            food: [
                {
                    hrid: '/items/food_a',
                    triggers: [{ dependencyHrid: '/x', conditionHrid: '/y', comparatorHrid: '/z', value: 3 }],
                },
                null,
                null,
            ],
            drinks: [{ hrid: '/items/drink_a', triggers: null }, null, null],
            abilities: [
                { hrid: '/abilities/aura', level: 3, triggers: null },
                {
                    hrid: '/abilities/strike',
                    level: 5,
                    triggers: [{ dependencyHrid: '/a', conditionHrid: '/b', comparatorHrid: '/c', value: 1 }],
                },
                null,
                null,
                null,
            ],
            houseRooms: { '/house_rooms/dojo': 5, '/house_rooms/gym': 3 },
            guildShrineLevels: { '/guild_buffs/force_combat': 4 },
            guildCombatBuffs: [],
            achievementCombatBuffs: [
                { typeHrid: '/buff_types/wisdom', flatBoost: 0.02 },
                { typeHrid: '/buff_types/rare_find', flatBoost: 0.02 },
                { typeHrid: '/buff_types/damage', ratioBoost: 0.02 },
            ],
            achievementBuffsOff: ['/buff_types/rare_find'],
            scrollBuffs: ['/buff_types/wisdom'],
        };
    }

    test('Moo Pass survives Export then Import', () => {
        const back = (dto) => parseShykaiImport(JSON.stringify(buildShykaiExportPlayer(dto, 'Milkman'))).players[0];
        expect(back({ ...fullDTO(), mooPass: true }).mooPass).toBe(true);
        expect(back(fullDTO()).mooPass).toBeUndefined();
    });

    test.each([
        ['levels and crates', { labyrinthCombatDamageLevel: 9 }, ['/items/expert_tea_crate'], 9],
        ['known to be none', {}, [], 0],
        ['not stated', undefined, undefined, null],
    ])("an export's labyrinth setup comes back beside its player: %s", (_label, labyrinth, labyrinthCrates, damage) => {
        const slot = { player: { attackLevel: 100 }, labyrinth, labyrinthCrates };
        const [setup] = parseShykaiImport(JSON.stringify(slot)).labyrinthSetups;

        expect(setup.levels?.labyrinthCombatDamageLevel ?? null).toBe(damage);
        expect(setup.crates).toEqual(labyrinthCrates ?? null);
    });

    test('shrines and achievements are also written the way Shykai reads them', () => {
        mocks.clientData.achievementDetailMap = {
            '/achievements/novice_a': { tierHrid: '/achievement_tiers/novice' },
            '/achievements/novice_b': { tierHrid: '/achievement_tiers/novice' },
            '/achievements/veteran_a': { tierHrid: '/achievement_tiers/veteran' },
            '/achievements/elite_a': { tierHrid: '/achievement_tiers/elite' },
            '/achievements/adept_a': { tierHrid: '/achievement_tiers/adept' },
        };
        const exportObj = buildShykaiExportPlayer(fullDTO(), 'Milkman');
        expect(exportObj.guildBuffs).toEqual({ '/guild_buffs/force_combat': 4 });
        // Rare Find is switched off, so its tier is written as not done
        expect(exportObj.achievements).toEqual({
            '/achievements/novice_a': true,
            '/achievements/novice_b': true,
            '/achievements/veteran_a': false,
            '/achievements/elite_a': true,
        });

        // Unknown shrines stay unknown, and a build with none names none
        expect(buildShykaiExportPlayer({ ...fullDTO(), guildShrineLevels: null }, 'M').guildBuffs).toBeUndefined();
        expect(buildShykaiExportPlayer({ ...fullDTO(), guildShrineLevels: {} }, 'M').guildBuffs).toBeUndefined();

        // A reader that knows only Shykai's keys gets the same build
        const { guildCombatBuffLevels: _g, achievementCombatBuffs: _a, achievementBuffsOff: _o, ...plain } = exportObj;
        const back = parseShykaiImport(JSON.stringify(plain)).players[0];
        expect(back.guildShrineLevels).toEqual({ '/guild_buffs/force_combat': 4 });
        expect(back.achievementBuffsOff).toEqual(['/buff_types/rare_find']);
    });

    test('an unknown Intelligence level exports as a number plus a marker and re-imports as unknown', () => {
        const dto = { ...fullDTO(), intelligenceUnknown: true };
        const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
        // Shykai and older builds still read a level
        expect(exportObj.player.intelligenceLevel).toBe(1);
        const back = parseShykaiImport(JSON.stringify(exportObj)).players[0];
        expect(back.intelligenceUnknown).toBe(true);
        expect(back.unknownLevels).toContain('intelligenceLevel');

        // A known level 1 stays known, and writes no marker
        const known = buildShykaiExportPlayer(fullDTO(), 'Milkman');
        expect(known.player.intelligenceUnknown).toBeUndefined();
        expect(parseShykaiImport(JSON.stringify(known)).players[0].intelligenceUnknown).toBeUndefined();
    });

    test('gives back an identical player build, including guild levels, house, achievements and scrolls', () => {
        const dto = fullDTO();
        const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
        const parsed = parseShykaiImport(JSON.stringify(exportObj));

        expect(parsed).not.toBeNull();
        expect(parsed.names[0]).toBe('Milkman');
        const back = parsed.players[0];

        expect(back.attackLevel).toBe(80);
        expect(back.defenseLevel).toBe(60);
        expect(back.staminaLevel).toBe(90);

        // Equipment lands on the real equipment-type keys, keyed exactly the
        // way the game's own DTOs are (TLA-045).
        expect(back.equipment['/equipment_types/head']).toEqual({ hrid: '/items/helm', enhancementLevel: 4 });
        expect(back.equipment['/equipment_types/main_hand']).toEqual({ hrid: '/items/sword', enhancementLevel: 6 });

        // Food/drinks/abilities, each with their triggers
        expect(back.food[0]).toEqual({
            hrid: '/items/food_a',
            triggers: [{ dependencyHrid: '/x', conditionHrid: '/y', comparatorHrid: '/z', value: 3 }],
        });
        expect(back.drinks[0]).toEqual({ hrid: '/items/drink_a', triggers: null });
        expect(back.abilities[0]).toEqual({ hrid: '/abilities/aura', level: 3, triggers: null });
        expect(back.abilities[1]).toEqual({
            hrid: '/abilities/strike',
            level: 5,
            triggers: [{ dependencyHrid: '/a', conditionHrid: '/b', comparatorHrid: '/c', value: 1 }],
        });

        // House
        expect(back.houseRooms).toEqual({ '/house_rooms/dojo': 5, '/house_rooms/gym': 3 });

        // Guild shrine levels — only the combat shrine is carried; the
        // skilling one in the same detail map is not a combat sim's concern.
        expect(back.guildShrineLevels).toEqual({ '/guild_buffs/force_combat': 4 });
        expect(back.guildCombatBuffs).toHaveLength(1);
        expect(back.guildCombatBuffs[0].ratioBoost).toBeCloseTo(0.003 + 3 * 0.003);

        // Achievements: the exact resolved buffs and their off-set round trip untouched
        expect(back.achievementCombatBuffs).toEqual(dto.achievementCombatBuffs);
        expect(back.achievementBuffsOff).toEqual(['/buff_types/rare_find']);
        expect(back.achievementBuffsDerived).toBe(true);

        // Scrolls
        expect(back.scrollBuffs).toEqual(['/buff_types/wisdom']);
    });

    test('a plain Shykai export (no Toolasha extensions) derives achievement buffs from completed achievements', () => {
        mocks.clientData.achievementDetailMap = {
            '/achievements/novice_1': { tierHrid: '/achievement_tiers/novice' },
            '/achievements/novice_2': { tierHrid: '/achievement_tiers/novice' },
        };
        const payload = JSON.stringify({
            player: { attackLevel: 50, equipment: [] },
            achievements: { '/achievements/novice_1': true, '/achievements/novice_2': true },
        });

        const dto = parseShykaiImport(payload).players[0];

        expect(dto.achievementBuffsDerived).toBe(true);
        const wisdom = dto.achievementCombatBuffs.find((b) => b.typeHrid === '/buff_types/wisdom');
        expect(wisdom).toBeTruthy();
        expect(dto.achievementBuffsOff).not.toContain('/buff_types/wisdom');
    });

    test('an import with no achievement data at all falls back to the manual, defaulted-off buffs', () => {
        const payload = JSON.stringify({ player: { attackLevel: 50, equipment: [] } });

        const dto = parseShykaiImport(payload).players[0];

        expect(dto.achievementBuffsManual).toBe(true);
        expect(dto.achievementCombatBuffs).toHaveLength(3);
        expect(dto.achievementBuffsOff).toEqual(dto.achievementCombatBuffs.map((b) => b.typeHrid));
    });

    test('an unrecognized scroll type is dropped rather than trusted as-is', () => {
        const payload = JSON.stringify({
            player: { attackLevel: 50, equipment: [] },
            scrollBuffs: ['/buff_types/wisdom', '/buff_types/not_a_real_scroll'],
        });

        const dto = parseShykaiImport(payload).players[0];
        expect(dto.scrollBuffs).toEqual(['/buff_types/wisdom']);
    });

    /**
     * The export's `itemLocationHrid` must be a real Shykai/game raw location
     * (`/item_locations/*`), not Toolasha's own canonical `/equipment_types/*`
     * slot key — pasting the export into an external Shykai-format simulator
     * reads that field to place gear, and every equipment type in this file's
     * own fixtures (and `parseShykaiImport`'s TLA-045 comment) confirms the
     * location's tail matches the equipment type's own, two-handed weapons
     * included (`/item_locations/two_hand`, not `/item_locations/main_hand`).
     */
    test('emits real /item_locations/* location hrids, not the /equipment_types/* slot key', () => {
        mocks.clientData.itemDetailMap['/items/bludgeon'] = {
            equipmentDetail: { type: '/equipment_types/two_hand' },
        };
        const dto = {
            ...fullDTO(),
            equipment: {
                '/equipment_types/head': { hrid: '/items/helm', enhancementLevel: 4 },
                '/equipment_types/two_hand': { hrid: '/items/bludgeon', enhancementLevel: 2 },
            },
        };

        const exportObj = buildShykaiExportPlayer(dto, 'Milkman');

        const byItem = Object.fromEntries(exportObj.player.equipment.map((e) => [e.itemHrid, e.itemLocationHrid]));
        expect(byItem['/items/helm']).toBe('/item_locations/head');
        expect(byItem['/items/bludgeon']).toBe('/item_locations/two_hand');
    });

    test('a cleared trigger list stays cleared on re-import while a default one stays default', () => {
        const dto = fullDTO();
        dto.food[0].triggers = [];
        dto.drinks[0].triggers = [];
        dto.abilities[0].triggers = [];

        const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
        expect(exportObj.triggerMap['/abilities/aura']).toEqual([]);
        // null means "follow the game's defaults": nothing is written for it
        expect(exportObj.triggerMap['/abilities/strike']).toHaveLength(1);
        dto.abilities[1].triggers = null;
        expect(buildShykaiExportPlayer(dto, 'Milkman').triggerMap['/abilities/strike']).toBeUndefined();

        const back = parseShykaiImport(JSON.stringify(exportObj)).players[0];
        expect(back.abilities[0].triggers).toEqual([]);
        expect(back.food[0].triggers).toEqual([]);
        expect(back.drinks[0].triggers).toEqual([]);
    });

    describe('guild shrine levels: unknown vs. confirmed guildless', () => {
        test('omits guildCombatBuffLevels when the DTO never learned the guild (undefined)', () => {
            const dto = fullDTO();
            delete dto.guildShrineLevels;

            const exportObj = buildShykaiExportPlayer(dto, 'Milkman');

            expect(exportObj.guildCombatBuffLevels).toBeUndefined();
        });

        test('round trip: an unknown guild stays unknown, not "confirmed guildless"', () => {
            const dto = fullDTO();
            delete dto.guildShrineLevels;

            const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
            const back = parseShykaiImport(JSON.stringify(exportObj)).players[0];

            // Not `{}`: an omitted block must leave the map missing entirely,
            // the same distinction parseShykaiImport itself documents for a
            // plain import with no `guildCombatBuffLevels` field at all.
            expect(back.guildShrineLevels).toBeUndefined();
        });

        test('a genuinely guildless DTO ({}) still round trips as guildless, not unknown', () => {
            const dto = { ...fullDTO(), guildShrineLevels: {} };

            const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
            expect(exportObj.guildCombatBuffLevels).toEqual({ force: 0 });

            const back = parseShykaiImport(JSON.stringify(exportObj)).players[0];
            expect(back.guildShrineLevels).toEqual({});
        });
    });

    describe('achievement buff provenance', () => {
        test('a manual-default player round trips as manual, not relabelled "Derived"', () => {
            const dto = {
                ...fullDTO(),
                achievementBuffsOff: ['/buff_types/wisdom', '/buff_types/rare_find', '/buff_types/damage'],
                achievementBuffsManual: true,
                achievementBuffsDerived: false,
            };

            const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
            expect(exportObj.achievementBuffsManual).toBe(true);

            const back = parseShykaiImport(JSON.stringify(exportObj)).players[0];
            expect(back.achievementBuffsManual).toBe(true);
            expect(back.achievementBuffsDerived).toBeUndefined();
        });

        test('a derived player round trips as derived', () => {
            const dto = { ...fullDTO(), achievementBuffsManual: false, achievementBuffsDerived: true };

            const exportObj = buildShykaiExportPlayer(dto, 'Milkman');
            expect(exportObj.achievementBuffsManual).toBe(false);

            const back = parseShykaiImport(JSON.stringify(exportObj)).players[0];
            expect(back.achievementBuffsDerived).toBe(true);
            expect(back.achievementBuffsManual).toBeUndefined();
        });
    });
});

describe("buildPlayerDTOFromProfile — the player's game mode", () => {
    test('carries the game mode the shared profile reports, and nothing when it reports none', () => {
        const withMode = buildPlayerDTOFromProfile({
            characterID: 'char1',
            profile: { characterSkills: [], wearableItemMap: {}, sharableCharacter: { gameMode: 'ironcow' } },
        });
        const without = buildPlayerDTOFromProfile({
            characterID: 'char2',
            profile: { characterSkills: [], wearableItemMap: {} },
        });

        expect(withMode.gameMode).toBe('ironcow');
        expect(without.gameMode).toBeUndefined();
    });
});

/**
 * What a pasted build can do to the import, and what the talismans do on the way out and back in.
 *
 * The worst outcome is a build that loads quietly different from the one copied (a belt without its talismans, a
 * level above the game's cap); a refused paste with its message is the mild one.
 */
describe('Shykai import and export: slotted talismans and hand-edited pastes', () => {
    const COMBAT = '/talisman_types/combat';
    const SKILLING = '/talisman_types/skilling';
    const ITEMS = {
        '/items/helm': { equipmentDetail: { type: '/equipment_types/head' } },
        '/items/belt': { equipmentDetail: { type: '/equipment_types/belt' } },
    };

    beforeEach(() => {
        mocks.clientData = {
            itemDetailMap: ITEMS,
            abilityDetailMap: {},
            talismanModifierDetailMap: {
                '/talisman_modifiers/armor': { hrid: '/talisman_modifiers/armor', talismanTypeHrid: COMBAT },
                '/talisman_modifiers/haste': { hrid: '/talisman_modifiers/haste', talismanTypeHrid: COMBAT },
                '/talisman_modifiers/gather': { hrid: '/talisman_modifiers/gather', talismanTypeHrid: SKILLING },
            },
        };
    });

    const paste = (player, extra = {}) =>
        JSON.stringify({ player: { attackLevel: 80, equipment: [], ...player }, ...extra });
    const line = (hrid, grade) => ({ hrid: `/talisman_modifiers/${hrid}`, grade });

    test('the talismans a Shykai export carries land on the player, in the sim shape', () => {
        const result = parseShykaiImport(
            paste({
                slottedTalismans: [
                    { talismanTypeHrid: COMBAT, slotIndex: 2, modifiers: [line('haste', 4)] },
                    { talismanTypeHrid: COMBAT, slotIndex: 1, modifiers: [line('armor', 6), line('haste', 2)] },
                    // A skilling talisman and a slot-0 record are not the sim's to wear
                    { talismanTypeHrid: SKILLING, slotIndex: 3, modifiers: [line('gather', 6)] },
                    { talismanTypeHrid: COMBAT, slotIndex: 0, modifiers: [line('armor', 6)] },
                ],
            })
        );

        expect(result.players[0].talismans).toEqual([
            { slotIndex: 1, modifiers: [line('armor', 6), line('haste', 2)] },
            { slotIndex: 2, modifiers: [line('haste', 4)] },
        ]);
    });

    describe('Export then Import keeps the talismans', () => {
        const roundTrip = (talismans) => {
            const dto = { attackLevel: 80, intelligenceLevel: 70, equipment: {}, talismans };
            const exported = buildShykaiExportPlayer(dto, 'Milkman');
            return { exported, back: parseShykaiImport(JSON.stringify(exported)).players[0] };
        };

        test.each([
            ['one talisman', [{ slotIndex: 1, modifiers: [line('armor', 6)] }]],
            [
                'several, two of the same type, nonzero grades',
                [
                    { slotIndex: 1, modifiers: [line('armor', 6), line('haste', 2)] },
                    { slotIndex: 2, modifiers: [line('armor', 3)] },
                    { slotIndex: 3, modifiers: [line('armor', 6), line('haste', 5)] },
                ],
            ],
        ])('%s come back equal', (_label, talismans) => {
            const { back } = roundTrip(talismans);
            expect(back.talismans).toEqual(talismans);
            expect(back.intelligenceLevel).toBe(70);
        });

        test('a skilling talisman is not written, a combat one beside it is (one type per talisman)', () => {
            const { exported, back } = roundTrip([
                { slotIndex: 1, modifiers: [line('armor', 6), line('haste', 2)] },
                { slotIndex: 2, modifiers: [line('gather', 6)] },
                { slotIndex: 3, modifiers: [line('gather', 1), line('gather', 4)] },
            ]);
            expect(exported.player.slottedTalismans).toEqual([
                { talismanTypeHrid: COMBAT, slotIndex: 1, modifiers: [line('armor', 6), line('haste', 2)] },
            ]);
            expect(back.talismans).toEqual([{ slotIndex: 1, modifiers: [line('armor', 6), line('haste', 2)] }]);
        });

        test('only skilling talismans: no field at all', () => {
            const { exported } = roundTrip([{ slotIndex: 2, modifiers: [line('gather', 6)] }]);
            expect('slottedTalismans' in exported.player).toBe(false);
        });

        test('without the modifier table combat cannot be told from skilling, so nothing is written', () => {
            delete mocks.clientData.talismanModifierDetailMap;
            const { exported, back } = roundTrip([
                { slotIndex: 1, modifiers: [line('armor', 6)] },
                { slotIndex: 2, modifiers: [line('gather', 6)] },
            ]);
            expect('slottedTalismans' in exported.player).toBe(false);
            expect(back.talismans).toBeUndefined();
        });

        test.each([[undefined], [[]]])('a player with no talismans (%j) exports no field, as before', (talismans) => {
            const { exported, back } = roundTrip(talismans);
            expect('slottedTalismans' in exported.player).toBe(false);
            expect(back.talismans).toBeUndefined();
        });
    });

    test('an export with no talismans, or junk in the field, leaves the player with none', () => {
        expect(parseShykaiImport(paste({})).players[0].talismans).toBeUndefined();
        expect(parseShykaiImport(paste({ slottedTalismans: 'x' })).players[0].talismans).toBeUndefined();
        expect(parseShykaiImport(paste({ slottedTalismans: [null, 5, {}] })).players[0].talismans).toBeUndefined();
    });

    test('a hand-edited talisman list is cleaned on the way in', () => {
        const dto = parseShykaiImport(
            paste({
                slottedTalismans: [
                    {
                        talismanTypeHrid: COMBAT,
                        slotIndex: 1,
                        modifiers: [
                            line('armor', 99),
                            line('armor', 2),
                            line('haste', 0),
                            line('gone_in_a_patch', 3),
                            line('gather', 3),
                            line('haste', 2.7),
                        ],
                    },
                    // A second record for slot 1, and a slot past the belt's three
                    { talismanTypeHrid: COMBAT, slotIndex: 1, modifiers: [line('armor', 1)] },
                    { talismanTypeHrid: COMBAT, slotIndex: 4, modifiers: [line('armor', 1)] },
                    { talismanTypeHrid: COMBAT, slotIndex: 2.5, modifiers: [line('armor', 1)] },
                ],
            })
        ).players[0];

        // First record wins its slot; a line type once; unknown and non-combat lines dropped; grades whole, 1..max
        expect(dto.talismans).toEqual([{ slotIndex: 1, modifiers: [line('armor', 6), line('haste', 1)] }]);
    });

    test('a null where a record belongs is read past or refuses the paste, and never throws', () => {
        expect(parseShykaiImport('null')).toBeNull();
        expect(parseShykaiImport(JSON.stringify({ 1: 'null', 2: '5' }))).toBeNull();
        expect(parseShykaiImport(paste({ equipment: [null] }))).not.toBeNull();
        expect(
            parseShykaiImport(paste({}, { food: { '/action_types/combat': [null, { itemHrid: '/items/x' }] } }))
        ).not.toBeNull();
        expect(
            parseShykaiImport(paste({}, { abilities: [null, { abilityHrid: '/abilities/a', level: 2 }] }))
        ).not.toBeNull();
        expect(parseShykaiImport(paste({}, { food: 7, drinks: 'x', abilities: {} }))).not.toBeNull();
        expect(
            parseShykaiImport(
                paste({}, { abilities: [{ abilityHrid: '/abilities/a' }], triggerMap: { '/abilities/a': [null] } })
            )
        ).toBeNull();
    });

    test('levels and enhancement are whole numbers inside the game ranges', () => {
        const result = parseShykaiImport(
            paste(
                {
                    attackLevel: '120',
                    meleeLevel: 99999,
                    defenseLevel: -5,
                    magicLevel: 'abc',
                    equipment: [
                        { itemLocationHrid: '/item_locations/head', itemHrid: '/items/helm', enhancementLevel: 35 },
                        { itemLocationHrid: '/item_locations/belt', itemHrid: '/items/belt', enhancementLevel: -2 },
                    ],
                },
                {
                    abilities: [{ abilityHrid: '/abilities/a', level: '15' }],
                    houseRooms: { '/house_rooms/dojo': 500, '/house_rooms/gym': '3', '/house_rooms/forge': -1 },
                }
            )
        );
        const dto = result.players[0];

        expect(dto.attackLevel).toBe(120);
        expect(dto.meleeLevel).toBe(200);
        expect(dto.defenseLevel).toBe(1);
        expect(dto.magicLevel).toBe(1);
        expect(dto.equipment['/equipment_types/head'].enhancementLevel).toBe(20);
        expect(dto.equipment['/equipment_types/belt'].enhancementLevel).toBe(0);
        expect(dto.abilities[0].level).toBe(15);
        expect(dto.houseRooms).toEqual({ '/house_rooms/dojo': 8, '/house_rooms/gym': 3, '/house_rooms/forge': 0 });
    });

    test('a pasted name is plain text: no markup, a string, a sane length', () => {
        const names = (name) => parseShykaiImport(paste({}, { name })).names[0];

        expect(names('<img src=x onerror=alert(1)>')).toBe('img src=x onerror=alert(1)');
        expect(names({ toString: () => 'x' })).toBe('Player 1');
        expect(names('A'.repeat(500))).toHaveLength(40);
        expect(names('<>')).toBe('Player 1');
    });

    test('lists past the game slot counts are cut, not loaded', () => {
        const slots = (n, key) => Array.from({ length: n }, (_, i) => ({ [key]: `/x/${i}` }));
        const dto = parseShykaiImport(
            paste(
                {},
                {
                    food: { '/action_types/combat': slots(6, 'itemHrid') },
                    drinks: { '/action_types/combat': slots(6, 'itemHrid') },
                    abilities: slots(9, 'abilityHrid'),
                }
            )
        ).players[0];
        expect([dto.food.length, dto.drinks.length, dto.abilities.length]).toEqual([3, 3, 5]);
    });

    test('clamped values and cut lists come back as one note per player; a clean paste has none', () => {
        const slots = (n, key) => Array.from({ length: n }, (_, i) => ({ [key]: `/x/${i}` }));
        const result = parseShykaiImport(
            paste(
                { meleeLevel: 99999, name: 'Milkman' },
                {
                    food: { '/action_types/combat': slots(5, 'itemHrid') },
                    abilities: slots(7, 'abilityHrid'),
                    houseRooms: { '/house_rooms/dojo': 500 },
                }
            )
        );
        expect(result.notes).toHaveLength(1);
        expect(result.notes[0].slot).toBe(1);
        expect(result.notes[0].text).toContain('combat levels');
        expect(result.notes[0].text).toContain('house room levels');
        expect(result.notes[0].text).toContain('2 food');
        expect(result.notes[0].text).toContain('2 abilities');

        expect(parseShykaiImport(paste({ meleeLevel: 90 }, {})).notes).toEqual([]);
        // An empty trailing slot loses nothing, so says nothing
        const padded = parseShykaiImport(
            paste({ meleeLevel: 90 }, { food: { '/action_types/combat': [{ itemHrid: '/x/0' }, null, null, null] } })
        );
        expect(padded.notes).toEqual([]);
    });
});
