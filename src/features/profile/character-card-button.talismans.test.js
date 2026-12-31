/** @vitest-environment happy-dom */
// The View Card link's belt and talismans, built through the real sheet builder and read back the way the
// external viewer splits it.
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { SLOTTED_TALISMANS, UNSLOTTED_TALISMANS } from '../../__fixtures__/talisman-3a-30404.js';
import { APPEARANCE_GAME_DATA } from '../../__fixtures__/talisman-appearance.js';

const game = vi.hoisted(() => ({
    characterId: 'char-1',
    characterData: null,
    snapshots: [],
    onScore: null,
    clientData: null,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn((key) => key !== 'characterCard_extraAuras'), onSettingChange: vi.fn() },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        getInitClientData: () => game.clientData,
        getCurrentCharacterId: () => game.characterId,
        hasTalismansLoaded: () => Array.isArray(game.characterData?.characterTalismans),
        getCharacterTalismans: () => [...(game.characterData?.characterTalismans || [])],
        getSlottedTalismans: () => (game.characterData?.characterTalismans || []).filter((row) => row.slotIndex >= 1),
        characterGuildBuffMap: {},
    },
}));
vi.mock('./score-calculator.js', () => ({
    calculateCombatScore: vi.fn(async () => {
        game.onScore?.();
        return { total: 1 };
    }),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        getAllSnapshots: () => game.snapshots,
        resolveEquipment: (snapshot) => snapshot.equipment,
    },
}));

import { handleViewCardClick, handleViewCardFromSnapshot } from './character-card-button.js';

const at = (slot, item, enhancementLevel = 0) => ({
    itemLocationHrid: `/item_locations/${slot}`,
    itemHrid: `/items/${item}`,
    enhancementLevel,
});
const talisman = (slotIndex, lines, extra = {}) => ({
    id: 9000 + slotIndex,
    talismanTypeHrid: '/talisman_types/combat',
    iconHrid: '',
    slotIndex,
    modifiers: lines.map(([name, grade]) => ({ hrid: `/talisman_modifiers/${name}`, grade })),
    ...extra,
});
const map = (rows) => Object.fromEntries(rows.map((row) => [row.itemLocationHrid, row]));

/** The viewer's split rules: sections on ';', entries on ',', fields on '.' */
function parse(url) {
    const [general, skills, equipment, abilities, food, housing, achievements, talismans, ...rest] = url
        .split('?urpt=')[1]
        .split(';');
    const lines = (entry) => {
        if (!entry) return null;
        const [icon, ...fields] = entry.split('.');
        expect(fields).toHaveLength(8);
        const out = [];
        for (let i = 0; i < 8; i += 2) if (fields[i]) out.push([fields[i], Number(fields[i + 1])]);
        return { icon, lines: out };
    };
    return {
        general: general.split(','),
        skills: skills.split(','),
        equipment: equipment.split(','),
        abilities: abilities.split(','),
        food: food.split(','),
        housing: housing.split(','),
        achievements,
        talismans: talismans.split(',').map(lines),
        rest,
    };
}

// Viewer order: back,head,trinket,main_hand,body,off_hand,hands,legs,pouch,shoes,necklace,earrings,ring,charm,belt
const equipmentOf = (filled) => {
    const out = new Array(15).fill('');
    for (const [index, value] of Object.entries(filled)) out[index] = value;
    return out;
};
const MAIN = 3;
const BELT = 14;

const WORN = [at('two_hand', 'arcane_bow', 5), at('charm', 'ranged_charm'), at('belt', 'large_talisman_belt', 12)];

const lineNames = (row) => row.modifiers.map((m) => [m.hrid.replace('/talisman_modifiers/', ''), m.grade]);

beforeEach(() => {
    game.characterId = 'char-1';
    game.onScore = null;
    game.clientData = { itemDetailMap: {}, ...APPEARANCE_GAME_DATA };
    game.characterData = {
        character: { id: 'char-1', name: 'Me' },
        characterSkills: [{ skillHrid: '/skills/attack', level: 80 }],
        characterItems: WORN,
        characterTalismans: [...SLOTTED_TALISMANS, ...UNSLOTTED_TALISMANS],
    };
    game.snapshots = [];
});

const worn = async (profileData) => parse(await handleViewCardClick(profileData, { open: false }));
const fromLoadout = async (id) => parse(await handleViewCardFromSnapshot('L', id, { open: false }));

describe('own worn-build card', () => {
    test('every section lands where the viewer reads it', async () => {
        game.characterData.characterTalismans = [...UNSLOTTED_TALISMANS, ...[...SLOTTED_TALISMANS].reverse()];
        const card = await worn();
        expect(card.general).toEqual(['Me', 'person_default', 'tshirt_default', '', '', '1']);
        expect(card.skills).toEqual(['', '', '', '80', '', '', '', '']);
        expect(card.equipment).toEqual(
            equipmentOf({ [MAIN]: 'arcane_bow.5', 13: 'ranged_charm.', [BELT]: 'large_talisman_belt.12' })
        );
        expect(card.abilities).toEqual(new Array(8).fill(''));
        expect(card.food).toEqual(new Array(6).fill(''));
        expect(card.housing).toEqual(new Array(7).fill(''));
        expect(card.achievements).toBe('000000');
        expect(card.talismans).toEqual(SLOTTED_TALISMANS.map((row) => ({ icon: 'combat', lines: lineNames(row) })));
        expect(card.rest).toEqual([]);
    });

    test('slots are by slotIndex, a gap stays empty, duplicates and icons are kept, a +0 belt has no level', async () => {
        game.characterData.characterItems = [at('belt', 'small_talisman_belt')];
        game.characterData.characterTalismans = [
            talisman(
                3,
                [
                    ['armor', 6],
                    ['armor', 1],
                    ['smite', 3],
                    ['threat_reduction', 2],
                ],
                { iconHrid: '/talisman_icons/combat' }
            ),
            talisman(0, [['armor', 5]]),
            talisman(1, [['echo', 4]], { iconHrid: '/talisman_icons/alchemy' }),
        ];
        const card = await worn();
        expect(card.equipment).toEqual(equipmentOf({ [BELT]: 'small_talisman_belt.' }));
        expect(card.talismans).toEqual([
            // An icon of the other type is not the record's: the type default, as the game draws it
            { icon: 'combat', lines: [['echo', 4]] },
            null,
            {
                icon: 'combat',
                lines: [
                    ['armor', 6],
                    ['armor', 1],
                    ['smite', 3],
                    ['threat_reduction', 2],
                ],
            },
        ]);
    });

    test('a combat card leaves a slotted skilling talisman out and keeps the others in place', async () => {
        game.characterData.characterTalismans = [
            talisman(1, [['milking_speed', 2]], { talismanTypeHrid: '/talisman_types/skilling' }),
            talisman(2, [['armor', 1]]),
        ];
        expect((await worn()).talismans).toEqual([null, { icon: 'combat', lines: [['armor', 1]] }, null]);
    });

    test('a server without talismans sends three empty entries', async () => {
        delete game.characterData.characterTalismans;
        game.characterData.characterItems = [at('main_hand', 'sword')];
        const url = await handleViewCardClick(undefined, { open: false });
        expect(url.endsWith(';000000;,,')).toBe(true);
        expect(parse(url).equipment).toEqual(equipmentOf({ [MAIN]: 'sword.' }));
    });
});

describe('profile card', () => {
    const profile = (id, extra = {}) => ({
        profile: {
            sharableCharacter: { id, name: 'P' },
            wearableItemMap: map([at('main_hand', 'sword', 2), at('belt', 'medium_talisman_belt')]),
            equippedAbilities: [],
            ...extra,
        },
    });
    // The captured shape of a shared profile's row: no id, no icon
    const shared = [
        {
            talismanTypeHrid: '/talisman_types/combat',
            modifiers: [{ hrid: '/talisman_modifiers/fortify', grade: 2 }],
            slotIndex: 2,
        },
    ];

    test("another player's card carries what their profile lists", async () => {
        const card = await worn(profile('other', { slottedTalismans: shared }));
        expect(card.equipment).toEqual(equipmentOf({ [MAIN]: 'sword.2', [BELT]: 'medium_talisman_belt.' }));
        expect(card.talismans).toEqual([null, { icon: 'combat', lines: [['fortify', 2]] }, null]);
    });

    test("another player's card with no list never borrows the local talismans", async () => {
        const card = await worn(profile('other'));
        expect(card.talismans).toEqual([null, null, null]);
    });

    test('a verified own profile uses the own records, which carry the icon', async () => {
        game.characterData.characterTalismans = [talisman(1, [['echo', 6]])];
        const card = await worn(profile('char-1', { slottedTalismans: shared }));
        expect(card.talismans).toEqual([{ icon: 'combat', lines: [['echo', 6]] }, null, null]);
    });
});

describe('loadout card', () => {
    const loadout = (id, actionTypeHrid, extra) => ({
        id,
        name: 'L',
        actionTypeHrid,
        equipment: [at('two_hand', 'spiked_bulwark', 7), at('belt', 'small_talisman_belt')],
        abilities: [],
        food: [],
        drinks: [],
        ...extra,
    });

    test("wears the loadout's belt and talismans, not the ones worn now", async () => {
        game.snapshots = [loadout(1, '/action_types/combat', { talismanIdMap: { 1: 0, 2: 2801, 3: 2907 } })];
        const card = await fromLoadout(1);
        expect(card.equipment).toEqual(equipmentOf({ [MAIN]: 'spiked_bulwark.7', [BELT]: 'small_talisman_belt.' }));
        expect(card.talismans).toEqual([
            null,
            { icon: 'combat', lines: [['healing_amplify', 1]] },
            { icon: 'combat', lines: lineNames(SLOTTED_TALISMANS[0]) },
        ]);
    });

    test('a loadout naming no talismans and no belt sends none', async () => {
        game.snapshots = [loadout(1, '/action_types/combat', { equipment: [] })];
        const card = await fromLoadout(1);
        expect(card.equipment).toEqual(equipmentOf({}));
        expect(card.talismans).toEqual([null, null, null]);
    });

    test('a skilling loadout shows the skilling talismans it names', async () => {
        // A chosen icon of the record's own type, so the type default cannot pass for it
        game.characterData.characterTalismans = UNSLOTTED_TALISMANS.map((row) => ({
            ...row,
            iconHrid: row.id === 2837 ? '/talisman_icons/alchemy' : '',
        }));
        game.snapshots = [loadout(1, '/action_types/milking', { talismanIdMap: { 1: 2837 } })];
        expect((await fromLoadout(1)).talismans).toEqual([
            { icon: 'alchemy', lines: [['milking_speed', 2]] },
            null,
            null,
        ]);
    });

    test('a character switch during the await builds no card', async () => {
        game.snapshots = [loadout(1, '/action_types/combat', { talismanIdMap: { 1: 2907 } })];
        game.onScore = () => {
            game.characterId = 'char-2';
        };
        expect(await handleViewCardFromSnapshot('L', 1, { open: false })).toBeUndefined();
        game.characterId = 'char-1';
        expect(await handleViewCardClick(undefined, { open: false })).toBeUndefined();
    });
});
