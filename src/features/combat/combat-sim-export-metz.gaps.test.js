/**
 * What the Metz export carries beside gear: skill XP, MooPass, a teammate's food and drinks, the group
 * loadout and community buffs. Through the real constructPartyPlayer and loadout builder, as on the Metz
 * site: no live character, everything read from the game page's GM bridge.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildCombatProfile } from '../../__fixtures__/wire/profile-shared-combat.js';

const mocks = vi.hoisted(() => ({ loadouts: [] }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: null,
        battleData: null,
        characterEquipment: new Map(),
        getInitClientData: vi.fn(() => null),
        getCurrentCharacterId: vi.fn(() => null),
        getPartyMembers: vi.fn(() => ({ members: [], source: 'none', updatedAt: null })),
        getCurrentActions: vi.fn(() => null),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: { available: false, getJSON: vi.fn(async () => null), setJSON: vi.fn(async () => {}) },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../utils/profile-command.js', () => ({ getGameCore: () => null }));
vi.mock('./combat-sim-loadouts-metz.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getMetzLoadouts: vi.fn(() => mocks.loadouts),
}));

const { constructMetzTeamExport, applyLoadoutOverrideToMetzCharacter } = await import('./combat-sim-export-metz.js');
const { GM_PARTY_LOADOUTS_KEY } = await import('./combat-sim-party-loadouts-metz.js');

const HOUR = 60 * 60 * 1000;
let gm;

const gear = (itemHrid, enhancementLevel = 5) => ({
    itemLocationHrid: '/item_locations/main_hand',
    itemHrid,
    enhancementLevel,
});

/** The bridged character: in a party, its slot naming saved loadout 31 */
function selfCharacter({ slot = 31, mateSlot = 77, status = 'battling' } = {}) {
    return {
        character: { id: 100, name: 'Self' },
        characterSkills: [
            { skillHrid: '/skills/stamina', level: 100, experience: 10000000 },
            { skillHrid: '/skills/ranged', level: 1, experience: 0 },
        ],
        characterAbilities: [{ abilityHrid: '/abilities/poke', level: 50 }],
        characterItems: [
            { ...gear('/items/solo_sword', 3), count: 1 },
            { ...gear('/items/group_bow', 10), itemLocationHrid: '/item_locations/inventory', count: 1 },
        ],
        combatUnit: { combatAbilities: [] },
        communityBuffs: [{ hrid: '/community_buff_types/experience', level: 7 }],
        characterLoadoutMap: {
            31: {
                wearableMap: { '/item_locations/main_hand': '100::/item_locations/inventory::/items/group_bow::10' },
                abilityMap: { 1: '/abilities/poke' },
                foodItemHrids: ['/items/spaceberry_cake', ''],
                drinkItemHrids: [''],
            },
        },
        partyInfo: {
            party: { status },
            partySlotMap: {
                1: { characterID: 100, characterLoadoutID: slot },
                2: { characterID: 7, characterLoadoutID: mateSlot },
            },
        },
    };
}

const storedLoadout = (level = 10) => ({
    id: '31',
    name: 'Group',
    equipment: [gear('/items/group_bow', level)],
    abilities: [{ abilityHrid: '/abilities/poke', level: 50 }],
    food: [{ itemHrid: '/items/spaceberry_cake' }],
    drinks: [],
    triggerMap: {},
});

function seed({ character = selfCharacter(), profile = {}, profileAge = 2 * HOUR, viewedAge = null, viewedSlot } = {}) {
    const now = Date.now();
    gm.set('toolasha_init_character_data', JSON.stringify(character));
    gm.set(
        'toolasha_init_client_data',
        JSON.stringify({
            itemDetailMap: { '/items/ultra_magic_coffee': { categoryHrid: '/item_categories/drink' } },
            abilityDetailMap: {},
        })
    );
    gm.set(
        'toolasha_profile_list',
        JSON.stringify([
            {
                characterID: 7,
                characterName: 'Mate',
                timestamp: now - profileAge,
                profile: buildCombatProfile(7, profile),
            },
        ])
    );
    if (viewedAge !== null) {
        const loadout = {
            actionTypeHrid: '/action_types/combat',
            wearableItemMap: { '/item_locations/main_hand': gear('/items/viewed_sword', 8) },
            equippedAbilities: [{ abilityHrid: '/abilities/poke', level: 41, slotNumber: 1 }],
            combatConsumables: [{ itemHrid: '/items/marsberry_cake' }],
            abilityCombatTriggersMap: {},
            consumableCombatTriggersMap: { '/items/marsberry_cake': [] },
        };
        const entry = { capturedAt: now - viewedAge, loadout, ...(viewedSlot && { slotLoadoutId: viewedSlot }) };
        gm.set(GM_PARTY_LOADOUTS_KEY, JSON.stringify({ ownerCharacterId: '100', entries: { 7: entry } }));
    }
}

const team = async () => {
    const [self, mate] = await constructMetzTeamExport('100');
    return { self, mate };
};

beforeEach(() => {
    gm = new Map();
    mocks.loadouts = [storedLoadout()];
    globalThis.GM_getValue = vi.fn((key, fallback) => (gm.has(key) ? gm.get(key) : fallback));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    delete globalThis.GM_getValue;
    vi.restoreAllMocks();
});

describe('skill XP and MooPass', () => {
    test('total XP per combat skill, for yourself and a teammate; unknown or zero left out', async () => {
        seed();
        const { self, mate } = await team();

        expect(self.skillExperience).toEqual({ stamina: 10000000 });
        expect(mate.skillExperience).toEqual({ attack: 10000000, magic: 1377982640.6985395 });
        expect(mate.player.attackLevel).toBe(100);
    });

    test.each([true, false])("a teammate's MooPass is the profile's: %s", async (hasMooPass) => {
        seed({ profile: { hasMooPass } });
        expect((await team()).mate.hasMooPass).toBe(hasMooPass);
    });

    test('a profile without the field says nothing about MooPass', async () => {
        seed({ profile: { hasMooPass: null } });
        expect((await team()).mate).not.toHaveProperty('hasMooPass');
    });
});

describe("a teammate's food, drinks and community buffs", () => {
    test('come from the profile list, not the trigger map', async () => {
        seed({ profile: { consumables: ['spaceberry_cake', 'ultra_magic_coffee'] } });
        const { mate } = await team();

        expect(mate.food['/action_types/combat']).toEqual([{ itemHrid: '/items/spaceberry_cake' }]);
        expect(mate.drinks['/action_types/combat']).toEqual([{ itemHrid: '/items/ultra_magic_coffee' }]);
        expect(mate.skilling.enhancing).toEqual({ communityBuffs: { enhancingSpeed: 0, experience: 7 } });
    });
});

describe('the group combat loadout', () => {
    test('your slot marks the saved loadout it names, and a chosen override drops the mark', async () => {
        seed();
        const { self } = await team();

        expect(self.loadouts).toEqual([{ ...storedLoadout(), groupCombat: true }]);
        const overridden = applyLoadoutOverrideToMetzCharacter(self, { equipment: [], abilities: [] });
        expect(overridden.loadouts).toEqual([storedLoadout()]);
    });

    test.each([
        ['no loadout selected', () => seed({ character: selfCharacter({ slot: 0 }) })],
        ['a disbanded party', () => seed({ character: selfCharacter({ status: 'disbanded' }) })],
        [
            'a stored copy behind the enhancement level owned now',
            () => {
                mocks.loadouts = [storedLoadout(8)];
                seed();
            },
        ],
        [
            'a stored copy the saved loadout no longer matches',
            () => {
                const character = selfCharacter();
                character.characterLoadoutMap[31].abilityMap = { 1: '/abilities/smack' };
                seed({ character });
            },
        ],
    ])('no mark with %s', async (_label, arrange) => {
        arrange();
        expect((await team()).self.loadouts[0]).not.toHaveProperty('groupCombat');
    });

    test("a teammate's View Loadout newer than their profile rides as their marked loadout", async () => {
        seed({ viewedAge: HOUR, viewedSlot: 77 });
        const { mate } = await team();

        expect(mate.loadouts).toEqual([
            {
                id: 'group-combat',
                name: 'View Loadout',
                equipment: [gear('/items/viewed_sword', 8)],
                abilities: [{ abilityHrid: '/abilities/poke', level: 41 }],
                food: [{ itemHrid: '/items/marsberry_cake' }],
                drinks: [],
                triggerMap: { '/items/marsberry_cake': [] },
                groupCombat: true,
            },
        ]);
        expect(mate.player.equipment).toEqual(mate.loadouts[0].equipment);
        expect(mate.food['/action_types/combat']).toEqual(mate.loadouts[0].food);
    });

    test.each([
        ['older than their profile', { viewedAge: 3 * HOUR }],
        ['of a loadout their slot no longer names', { viewedAge: HOUR, viewedSlot: 76 }],
    ])('a View Loadout %s is not offered as the group one', async (_label, options) => {
        seed(options);
        expect((await team()).mate).not.toHaveProperty('loadouts');
    });
});

// The importer's reading rules, written out from its source: an XP number of 0 or more is kept (so a null or
// '' would read as 0), MooPass only when strictly boolean, a loadout mark only when strictly true, a
// trigger list or null kept and an omitted hrid left to the defaults.
describe("read back by the importer's rules", () => {
    const experienceOf = (value) =>
        Object.fromEntries(Object.entries(value || {}).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) >= 0));

    test('every field arrives, and nothing unknown arrives as a value', async () => {
        seed({ viewedAge: HOUR, profile: { hasMooPass: false } });
        const [self, mate] = JSON.parse(JSON.stringify(await constructMetzTeamExport('100')));

        for (const character of [self, mate]) {
            const read = experienceOf(character.skillExperience);
            expect(Object.keys(read).length).toBeGreaterThan(0);
            expect(Object.values(read).every((xp) => xp > 0)).toBe(true);
            expect(character.loadouts.filter((loadout) => loadout.groupCombat === true)).toHaveLength(1);
            expect(Object.values(character.triggerMap).every((rows) => rows === null || Array.isArray(rows))).toBe(
                true
            );
        }
        expect(typeof mate.hasMooPass).toBe('boolean');
    });
});
