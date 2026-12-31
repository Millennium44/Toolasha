/**
 * Tests for the GM-storage bridge ownership guard in combat-sim-export.js.
 *
 * Covers the read side of the character-clobber fix: websocket.js stamps every GM-bridged
 * payload with a sibling `${key}_meta` key ({characterId, characterName, writtenAt}); these
 * tests exercise checkBridgeStamp()'s pass-through / refuse / stale-warn / legacy-accept
 * behavior, plus one end-to-end check through constructExportObject() to confirm the guard is
 * actually wired into the character-data read path that feeds the "Import from Toolasha" button.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const { dataManagerMock } = vi.hoisted(() => ({
    dataManagerMock: {
        characterData: null,
        battleData: null,
        characterEquipment: new Map(),
        getInitClientData: vi.fn(() => null),
        getCurrentCharacterId: vi.fn(() => null),
        getPartyMembers: vi.fn(() => ({ members: [], source: 'none', updatedAt: null })),
        getCurrentActions: vi.fn(() => null),
    },
}));

vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));

vi.mock('../../core/storage.js', () => ({
    default: {
        available: false,
        getJSON: vi.fn(async () => null),
        setJSON: vi.fn(async () => {}),
    },
}));

const {
    checkBridgeStamp,
    getLastBridgeIssue,
    getCharacterData,
    getBattleData,
    constructExportObject,
    constructSelfPlayer,
    requestFreshBattle,
} = await import('./combat-sim-export.js');

function metaFor(characterId, { characterName = 'Hero', writtenAt = Date.now() } = {}) {
    return JSON.stringify({ characterId, characterName, writtenAt });
}

beforeEach(() => {
    dataManagerMock.characterData = null;
    dataManagerMock.battleData = null;
    dataManagerMock.characterEquipment = new Map();
    dataManagerMock.getInitClientData.mockReset().mockReturnValue(null);
    dataManagerMock.getCurrentCharacterId.mockReset().mockReturnValue(null);
    dataManagerMock.getPartyMembers.mockReset().mockReturnValue({ members: [], source: 'none', updatedAt: null });
    dataManagerMock.getCurrentActions.mockReset().mockReturnValue(null);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    delete globalThis.GM_getValue;
    vi.restoreAllMocks();
});

describe('checkBridgeStamp', () => {
    test('no GM_getValue available (non-Tampermonkey context) is treated as safe to use', () => {
        expect(checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true })).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
    });

    test('legacy unstamped value (no meta key at all) is accepted with a "legacy, unverified" note', () => {
        globalThis.GM_getValue = vi.fn(() => null);

        const ok = checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true });

        expect(ok).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('legacy, unverified'));
    });

    test('matching read (stamp characterId equals the current character) passes through unchanged', () => {
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-1');
        globalThis.GM_getValue = vi.fn(() => metaFor('char-1'));

        const ok = checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true });

        expect(ok).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
    });

    test('matching numeric and string character IDs are the same bridge owner', () => {
        dataManagerMock.getCurrentCharacterId.mockReturnValue(30404);
        globalThis.GM_getValue = vi.fn(() => metaFor('30404'));

        const ok = checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true });

        expect(ok).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
    });

    test('mismatched read refuses with a clear console warning and a user-facing message', () => {
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-2');
        globalThis.GM_getValue = vi.fn(() => metaFor('char-1', { characterName: 'OtherToon' }));

        const ok = checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true });

        expect(ok).toBe(false);
        expect(getLastBridgeIssue()).toEqual(expect.stringContaining('OtherToon'));
        expect(getLastBridgeIssue()).toEqual(expect.stringContaining('another tab'));
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Refusing'));
    });

    test('mismatch is not refused when enforceOwner is false (e.g. client data / profile list)', () => {
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-2');
        globalThis.GM_getValue = vi.fn(() => metaFor('char-1'));

        const ok = checkBridgeStamp('toolasha_init_client_data', 'Client data', { enforceOwner: false });

        expect(ok).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
    });

    test('a stale payload warns but does not block, even when the character matches', () => {
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-1');
        const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
        globalThis.GM_getValue = vi.fn(() => metaFor('char-1', { writtenAt: twoHoursAgo }));

        const ok = checkBridgeStamp('toolasha_new_battle', 'Battle data', { enforceOwner: true });

        expect(ok).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('may be stale'));
    });

    test('a corrupt ownership stamp is refused for character-specific data', () => {
        globalThis.GM_getValue = vi.fn(() => '{not valid json');

        const ok = checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true });

        expect(ok).toBe(false);
        expect(getLastBridgeIssue()).toContain('corrupt ownership stamp');
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('re-focus the game tab'));
    });

    test('a present stamp without a character id is also refused', () => {
        globalThis.GM_getValue = vi.fn(() => JSON.stringify({ writtenAt: Date.now() }));

        expect(checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true })).toBe(false);
        expect(getLastBridgeIssue()).toContain('corrupt ownership stamp');
    });

    test('corrupt metadata does not block shared client data', () => {
        globalThis.GM_getValue = vi.fn(() => '{not valid json');

        expect(checkBridgeStamp('toolasha_init_client_data', 'Client data', { enforceOwner: false })).toBe(true);
        expect(getLastBridgeIssue()).toBeNull();
    });
});

describe('constructExportObject with the GM-storage fallback', () => {
    test('reads inventory from the bridged snapshot alone, ignoring a leftover per-action inventory key', () => {
        // An earlier build rewrote a separate inventory key on every action. The snapshot the game
        // tab writes when it opens a simulator is now the only inventory source, so a leftover
        // copy of that key must not overlay it with older items.
        dataManagerMock.getCurrentCharacterId.mockReturnValue(null);
        const snapshotItems = [{ id: 'now', count: 3 }];
        globalThis.GM_getValue = vi.fn((key) => {
            if (key === 'toolasha_init_character_data') {
                return JSON.stringify({ character: { id: 'char-mine', name: 'Me' }, characterItems: snapshotItems });
            }
            if (key === 'toolasha_init_character_data_meta' || key === 'toolasha_character_items_meta') {
                return metaFor('char-mine');
            }
            if (key === 'toolasha_character_items') {
                return JSON.stringify({ characterId: 'char-mine', characterItems: [{ id: 'old', count: 1 }] });
            }
            return null;
        });

        expect(getCharacterData().characterItems).toEqual(snapshotItems);
    });

    test('refuses and returns null when the character-data bridge belongs to another character', async () => {
        dataManagerMock.characterData = null; // force the GM fallback
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');

        globalThis.GM_getValue = vi.fn((key) => {
            if (key === 'toolasha_init_character_data') {
                return JSON.stringify({ character: { id: 'char-theirs', name: 'NotMe' }, characterSkills: [] });
            }
            if (key === 'toolasha_init_character_data_meta') {
                return metaFor('char-theirs', { characterName: 'NotMe' });
            }
            return null;
        });

        const result = await constructExportObject();

        expect(result).toBeNull();
        expect(getLastBridgeIssue()).toEqual(expect.stringContaining('NotMe'));
    });

    test('uses the GM fallback normally when its stamp matches the current character', async () => {
        dataManagerMock.characterData = null;
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');

        globalThis.GM_getValue = vi.fn((key) => {
            if (key === 'toolasha_init_character_data') {
                return JSON.stringify({ character: { id: 'char-mine', name: 'Me' }, characterSkills: [] });
            }
            if (key === 'toolasha_init_character_data_meta') {
                return metaFor('char-mine', { characterName: 'Me' });
            }
            return null;
        });

        const result = await constructExportObject();

        expect(result).not.toBeNull();
        expect(result.playerIDs[0]).toBe('Me');
        expect(getLastBridgeIssue()).toBeNull();
    });
});

describe('getBattleData on a simulator page', () => {
    // Shapes as websocket.js writes them: payload keys hold raw messages, `_meta` siblings the owner stamp
    function store(entries) {
        globalThis.GM_getValue = vi.fn((key, fallback) => (key in entries ? entries[key] : fallback));
    }
    const simOpenedFor = (id) => ({
        toolasha_init_character_data: JSON.stringify({ character: { id, name: id } }),
        toolasha_init_character_data_meta: metaFor(id),
    });
    const battle = (id) => JSON.stringify({ type: 'new_battle', players: [{ character: { id } }] });

    test("reads the battle of the character the simulator was opened for, whatever another tab's legacy slot holds", () => {
        store({
            ...simOpenedFor('char-b'),
            'toolasha_new_battle:char-b': battle('char-b'),
            'toolasha_new_battle:char-b_meta': metaFor('char-b'),
            'toolasha_new_battle:char-a': battle('char-a'),
            'toolasha_new_battle:char-a_meta': metaFor('char-a'),
            toolasha_new_battle: battle('char-a'),
            toolasha_new_battle_meta: metaFor('char-a'),
        });

        expect(getBattleData().players[0].character.id).toBe('char-b');
    });

    test("a stale owner stamp beside a new character snapshot does not pick the previous character's battle", () => {
        store({
            // The snapshot for B landed but its stamp write failed, leaving A's
            toolasha_init_character_data: JSON.stringify({ character: { id: 'char-b', name: 'char-b' } }),
            toolasha_init_character_data_meta: metaFor('char-a'),
            'toolasha_new_battle:char-b': battle('char-b'),
            'toolasha_new_battle:char-b_meta': metaFor('char-b'),
            'toolasha_new_battle:char-a': battle('char-a'),
            'toolasha_new_battle:char-a_meta': metaFor('char-a'),
        });

        expect(getBattleData().players[0].character.id).toBe('char-b');
    });

    test('falls back to the legacy slot only when its owner is the simulator character', () => {
        store({
            ...simOpenedFor('char-b'),
            toolasha_new_battle: battle('char-b'),
            toolasha_new_battle_meta: metaFor('char-b'),
        });
        expect(getBattleData().players[0].character.id).toBe('char-b');

        store({
            ...simOpenedFor('char-b'),
            toolasha_new_battle: battle('char-a'),
            toolasha_new_battle_meta: metaFor('char-a'),
        });
        expect(getBattleData()).toBeNull();
    });
});

describe('guildCombatBuffLevels in the export', () => {
    const SHRINE_KEYS = ['force', 'tempo', 'spirit', 'rarity', 'scholar'];

    function selfCharacter(extra = {}) {
        return {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            ...extra,
        };
    }

    afterEach(() => {
        delete dataManagerMock.getCharacterGuildBuffLevel;
        delete dataManagerMock.characterGuildBuffMap;
    });

    test("the character's own guild buff map becomes all five short keys, zeros included", async () => {
        dataManagerMock.characterData = selfCharacter({
            characterGuildBuffMap: {
                '/guild_buffs/force_combat': { level: 4 },
                '/guild_buffs/tempo_combat': { level: 4 },
                '/guild_buffs/spirit_combat': { level: 1 },
                '/guild_buffs/scholar_combat': { level: 3 },
            },
        });

        const result = await constructExportObject();
        const player = JSON.parse(result.exportObj[1]);

        expect(player.guildCombatBuffLevels).toEqual({ force: 4, tempo: 4, spirit: 1, rarity: 0, scholar: 3 });
        expect(Object.keys(player.guildCombatBuffLevels)).toEqual(SHRINE_KEYS);
    });

    test('skilling shrines never appear, and levels are clamped to non-negative integers', async () => {
        dataManagerMock.characterData = selfCharacter({
            characterGuildBuffMap: {
                '/guild_buffs/force_combat': { level: 2.7 },
                '/guild_buffs/tempo_combat': { level: -3 },
                '/guild_buffs/gathering_quantity': { level: 8 },
                '/guild_buffs/production_efficiency': { level: 5 },
            },
        });

        const result = await constructExportObject();
        const player = JSON.parse(result.exportObj[1]);

        expect(Object.keys(player.guildCombatBuffLevels)).toEqual(SHRINE_KEYS);
        expect(player.guildCombatBuffLevels.force).toBe(2);
        expect(player.guildCombatBuffLevels.tempo).toBe(0);
    });

    test('with no buff map on the snapshot, the live levels dataManager holds are used', async () => {
        dataManagerMock.characterData = selfCharacter();
        dataManagerMock.getCharacterGuildBuffLevel = vi.fn((hrid) => (hrid === '/guild_buffs/rarity_combat' ? 6 : 0));

        const result = await constructExportObject();
        const player = JSON.parse(result.exportObj[1]);

        expect(player.guildCombatBuffLevels).toEqual({ force: 0, tempo: 0, spirit: 0, rarity: 6, scholar: 0 });
    });

    test('a shrine bought since login outranks the level the login snapshot carried', async () => {
        dataManagerMock.characterData = selfCharacter({
            characterGuildBuffMap: {
                '/guild_buffs/force_combat': { level: 3 },
                '/guild_buffs/tempo_combat': { level: 2 },
            },
        });
        dataManagerMock.getCharacterGuildBuffLevel = vi.fn((hrid) => (hrid === '/guild_buffs/force_combat' ? 4 : 0));

        const result = await constructExportObject();
        const player = JSON.parse(result.exportObj[1]);

        expect(player.guildCombatBuffLevels).toEqual({ force: 4, tempo: 2, spirit: 0, rarity: 0, scholar: 0 });
    });

    test('the shrine buffs of a guild left since login are not exported', async () => {
        dataManagerMock.characterData = selfCharacter({
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 4 } },
        });
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');
        dataManagerMock.characterGuildBuffMap = {};
        dataManagerMock.getCharacterGuildBuffLevel = vi.fn(() => 0);

        const player = (await constructExportObject(null, true)).exportObj;

        expect(player).not.toHaveProperty('guildCombatBuffLevels');
        expect(player).not.toHaveProperty('guildBuffs');
    });

    test('a character whose shrine levels are simply unknown gets no key at all, and nor do blank slots', async () => {
        dataManagerMock.characterData = selfCharacter({ characterGuildBuffMap: {} });

        const result = await constructExportObject();
        const player = JSON.parse(result.exportObj[1]);

        expect(player).not.toHaveProperty('guildCombatBuffLevels');
        for (const slot of [2, 3, 4, 5]) {
            expect(JSON.parse(result.exportObj[slot])).not.toHaveProperty('guildCombatBuffLevels');
        }
    });

    test('the single-player format carries the block too', async () => {
        dataManagerMock.characterData = selfCharacter({
            characterGuildBuffMap: { '/guild_buffs/spirit_combat': { level: 9 } },
        });

        const result = await constructExportObject(null, true);

        expect(result.exportObj.guildCombatBuffLevels).toEqual({
            force: 0,
            tempo: 0,
            spirit: 9,
            rarity: 0,
            scholar: 0,
        });
    });

    test('party members get their levels from a shared profile, and no key when the profile cannot say', async () => {
        dataManagerMock.characterData = selfCharacter({
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 1 } },
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: {
                    1: { characterID: 'char-mine' },
                    2: { characterID: 'char-mate' },
                    3: { characterID: 'char-old' },
                },
            },
        });
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list'
                ? JSON.stringify([
                      {
                          characterID: 'char-mate',
                          characterName: 'Mate',
                          profile: { guildBuffLevelMap: { '/guild_buffs/tempo_combat': 5 } },
                      },
                      { characterID: 'char-old', characterName: 'Oldie', profile: {} },
                  ])
                : null
        );

        const result = await constructExportObject();

        expect(JSON.parse(result.exportObj[1]).guildCombatBuffLevels.force).toBe(1);
        expect(JSON.parse(result.exportObj[2]).guildCombatBuffLevels).toEqual({
            force: 0,
            tempo: 5,
            spirit: 0,
            rarity: 0,
            scholar: 0,
        });
        expect(JSON.parse(result.exportObj[3])).not.toHaveProperty('guildCombatBuffLevels');
    });

    test('an externally exported profile carries its own shrine levels', async () => {
        dataManagerMock.characterData = selfCharacter();
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list'
                ? JSON.stringify([
                      {
                          characterID: 'char-other',
                          characterName: 'Other',
                          profile: { guildBuffLevelMap: { '/guild_buffs/scholar_combat': 2 } },
                      },
                  ])
                : null
        );

        const result = await constructExportObject('char-other');

        expect(JSON.parse(result.exportObj[1]).guildCombatBuffLevels).toEqual({
            force: 0,
            tempo: 0,
            spirit: 0,
            rarity: 0,
            scholar: 2,
        });
    });
});

describe('guildBuffs and labyrinth blocks for the Shykai simulator', () => {
    afterEach(() => {
        delete dataManagerMock.getCharacterGuildBuffLevel;
    });

    test('guildBuffs carries only the five combat shrines by full hrid, zeros omitted', async () => {
        dataManagerMock.characterData = {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            characterGuildBuffMap: {
                '/guild_buffs/force_combat': { level: 4 },
                '/guild_buffs/tempo_combat': { level: 0 },
                '/guild_buffs/spirit_combat': { level: 2.9 },
                '/guild_buffs/gathering_quantity': { level: 8 },
                '/guild_buffs/production_efficiency': { level: 5 },
                '/guild_buffs/mystery_combat': { level: 3 },
            },
        };

        const result = await constructExportObject(null, true);

        expect(result.exportObj.guildBuffs).toEqual({
            '/guild_buffs/force_combat': 4,
            '/guild_buffs/spirit_combat': 2,
        });
        expect(result.exportObj.guildCombatBuffLevels.force).toBe(4);
    });

    test('no shrine above zero means no guildBuffs key', async () => {
        dataManagerMock.characterData = {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 0 } },
        };

        const result = await constructExportObject(null, true);

        expect(result.exportObj).not.toHaveProperty('guildBuffs');
    });

    test('party members get guildBuffs from bare-number profile levels', async () => {
        dataManagerMock.characterData = {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: { 1: { characterID: 'char-mine' }, 2: { characterID: 'char-mate' } },
            },
        };
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list'
                ? JSON.stringify([
                      {
                          characterID: 'char-mate',
                          characterName: 'Mate',
                          profile: {
                              guildBuffLevelMap: {
                                  '/guild_buffs/rarity_combat': 7,
                                  '/guild_buffs/tempo_combat': 0,
                                  '/guild_buffs/gathering_quantity': 9,
                              },
                          },
                      },
                  ])
                : null
        );

        const result = await constructExportObject();
        const mate = JSON.parse(result.exportObj[2]);

        expect(mate.guildBuffs).toEqual({ '/guild_buffs/rarity_combat': 7 });
        expect(mate).not.toHaveProperty('labyrinth');
    });

    test('labyrinth carries the five combat-relevant token levels, clamped, zeros omitted', async () => {
        dataManagerMock.characterData = {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            characterInfo: {
                labyrinthCombatDamageLevel: 8,
                labyrinthAttackSpeedLevel: 99,
                labyrinthCastSpeedLevel: 0,
                labyrinthCriticalRateLevel: 3,
                labyrinthExperienceLevel: 5,
                labyrinthSkillActionSpeedLevel: 6,
                labyrinthTorchCap: 200,
            },
        };

        const result = await constructExportObject(null, true);

        expect(result.exportObj.labyrinth).toEqual({
            labyrinthCombatDamageLevel: 8,
            labyrinthAttackSpeedLevel: 12,
            labyrinthCriticalRateLevel: 3,
            labyrinthExperienceLevel: 5,
        });
    });

    test('no owned tokens means no labyrinth key', async () => {
        dataManagerMock.characterData = {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            characterInfo: { labyrinthCombatDamageLevel: 0 },
        };

        const result = await constructExportObject(null, true);

        expect(result.exportObj).not.toHaveProperty('labyrinth');
    });
});

describe('party members whose cached profile cannot be trusted', () => {
    const DAY = 24 * 60 * 60 * 1000;

    /** Game-page character in a four-member party */
    function partyCharacter() {
        return {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: {
                    1: { characterID: 'char-mine' },
                    2: { characterID: 'char-fresh' },
                    3: { characterID: 'char-shy' },
                    4: { characterID: 'char-ghost', characterName: 'Ghost' },
                },
            },
        };
    }

    /** `profile_list` entries in the shape websocket.js stores them */
    function profiles(now) {
        return [
            {
                characterID: 'char-fresh',
                characterName: 'Fresh',
                timestamp: now - 60 * 1000,
                profile: {
                    characterSkills: [{ skillHrid: '/skills/attack', level: 90 }],
                    wearableItemMap: {
                        '/item_locations/main_hand': {
                            itemLocationHrid: '/item_locations/main_hand',
                            itemHrid: '/items/granite_bludgeon',
                            enhancementLevel: 3,
                        },
                    },
                },
            },
            {
                characterID: 'char-shy',
                characterName: 'Shy',
                timestamp: now - 3 * DAY,
                profile: {
                    characterSkills: [{ skillHrid: '/skills/stamina', level: 80 }],
                    hideWearableItems: true,
                    wearableItemMap: {},
                },
            },
        ];
    }

    test('a gearless member is still exported at their levels, with a warning; a missing one is named', async () => {
        const now = Date.now();
        dataManagerMock.characterData = partyCharacter();
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list' ? JSON.stringify(profiles(now)) : null
        );

        const result = await constructExportObject();

        expect(result.importedPlayerPositions).toEqual([true, true, true, false, false]);
        const shy = JSON.parse(result.exportObj[3]);
        expect(shy.player.staminaLevel).toBe(80);
        expect(shy.player.equipment).toEqual([]);
        expect(result.profileWarnings).toEqual([
            expect.objectContaining({ name: 'Shy', level: 'gearless' }),
            expect.objectContaining({ name: 'Ghost', level: 'missing' }),
        ]);
        expect(result.profileWarnings[0].text).toContain('hides equipment');
    });

    test('the party export names which slot is yours, wherever the game seated you', async () => {
        const now = Date.now();
        dataManagerMock.characterData = {
            ...partyCharacter(),
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: { 1: { characterID: 'char-fresh' }, 2: { characterID: 'char-mine' } },
            },
        };
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list' ? JSON.stringify(profiles(now)) : null
        );

        const result = await constructExportObject(null, false);

        expect(result.yourSlotIndex).toBe(2);
        expect(result.importedPlayerPositions[result.yourSlotIndex - 1]).toBe(true);
    });

    test('a party roster that leaves you out names no slot as yours', async () => {
        const now = Date.now();
        dataManagerMock.characterData = {
            ...partyCharacter(),
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: { 1: { characterID: 'char-fresh' } },
            },
        };
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list' ? JSON.stringify(profiles(now)) : null
        );

        const result = await constructExportObject(null, false);

        expect(result.importedPlayerPositions[0]).toBe(true);
        expect(result.yourSlotIndex).toBeNull();
    });

    test('a single-player export from a roster that leaves you out is still yours', async () => {
        const now = Date.now();
        dataManagerMock.characterData = {
            ...partyCharacter(),
            characterSkills: [{ skillHrid: '/skills/attack', level: 42 }],
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: { 1: { characterID: 'char-fresh' }, 2: { characterID: 'char-shy' } },
            },
        };
        globalThis.GM_getValue = vi.fn((key) =>
            key === 'toolasha_profile_list' ? JSON.stringify(profiles(now)) : null
        );

        const result = await constructExportObject(null, true);

        expect(result.exportObj.name).toBe('Me');
        expect(result.exportObj.player.attackLevel).toBe(42);
        expect(result.exportObj.player.equipment).toEqual([]);
    });

    test('an old but geared profile warns without changing what is exported', async () => {
        const now = Date.now();
        const list = profiles(now);
        list[0].timestamp = now - 2 * DAY;
        dataManagerMock.characterData = {
            ...partyCharacter(),
            partyInfo: {
                party: { actionHrid: '/actions/combat/fly', difficultyTier: 0 },
                partySlotMap: { 1: { characterID: 'char-mine' }, 2: { characterID: 'char-fresh' } },
            },
        };
        globalThis.GM_getValue = vi.fn((key) => (key === 'toolasha_profile_list' ? JSON.stringify(list) : null));

        const result = await constructExportObject();

        expect(JSON.parse(result.exportObj[2]).player.equipment).toHaveLength(1);
        expect(result.profileWarnings).toEqual([
            expect.objectContaining({ name: 'Fresh', level: 'stale', text: expect.stringContaining('2 d old') }),
        ]);
    });

    test('a character switch inside the profile read exports nothing', async () => {
        dataManagerMock.characterData = partyCharacter();
        globalThis.GM_getValue = vi.fn((key) => {
            if (key !== 'toolasha_profile_list') return null;
            dataManagerMock.characterData = { character: { id: 'char-alt', name: 'Alt' }, characterSkills: [] };
            return JSON.stringify(profiles(Date.now()));
        });

        expect(await constructExportObject()).toBeNull();
    });

    test('a character switch that has cleared the data but not yet loaded the next exports nothing', async () => {
        dataManagerMock.characterData = partyCharacter();
        globalThis.GM_getValue = vi.fn((key) => {
            if (key !== 'toolasha_profile_list') return null;
            // The switch empties the character data until the next character's arrives
            dataManagerMock.characterData = null;
            return JSON.stringify(profiles(Date.now()));
        });

        expect(await constructExportObject()).toBeNull();
    });

    test('a reconnect inside the profile read still takes the solo zone from the live queue', async () => {
        const loginCopy = {
            character: { id: 'char-mine', name: 'Me' },
            characterSkills: [],
            characterActions: [{ actionHrid: '/actions/combat/fly', difficultyTier: 0, isDone: false }],
        };
        dataManagerMock.characterData = loginCopy;
        dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');
        dataManagerMock.getCurrentActions.mockReturnValue([
            { actionHrid: '/actions/combat/smelly_planet', difficultyTier: 2, isDone: false },
        ]);
        globalThis.GM_getValue = vi.fn((key) => {
            if (key !== 'toolasha_profile_list') return null;
            // The same character's data arrives again (a reconnect) while the profiles are read
            dataManagerMock.characterData = { ...loginCopy };
            return JSON.stringify([]);
        });

        const result = await constructExportObject();

        expect(result.zone).toBe('/actions/combat/smelly_planet');
        expect(result.difficultyTier).toBe(2);
    });

    describe('roster source', () => {
        function midBattleCharacter() {
            return {
                character: { id: 'char-mine', name: 'Me' },
                characterSkills: [],
                // The game empties the login-time map for the whole battle.
                partyInfo: { party: {}, partySlotMap: {} },
            };
        }

        const BATTLE_ROSTER = [
            { characterID: 'char-mine', characterName: 'Me' },
            { characterID: 'char-fresh', characterName: 'Fresh' },
            { characterID: 'char-shy', characterName: 'Shy' },
        ];

        test('mid-battle, an empty slot map plus a battle roster still exports teammates', async () => {
            dataManagerMock.characterData = midBattleCharacter();
            dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');
            dataManagerMock.getPartyMembers.mockReturnValue({ members: BATTLE_ROSTER, source: 'battle', updatedAt: 1 });
            dataManagerMock.getCurrentActions.mockReturnValue([
                { actionHrid: '/actions/combat/fly', difficultyTier: 1, isDone: false },
            ]);
            globalThis.GM_getValue = vi.fn((key) =>
                key === 'toolasha_profile_list' ? JSON.stringify(profiles(Date.now())) : null
            );

            const result = await constructExportObject();

            expect(result.importedPlayerPositions).toEqual([true, true, true, false, false]);
            expect(result.playerIDs.slice(0, 3)).toEqual(['Me', 'Fresh', 'Shy']);
            expect(result.difficultyTier).toBe(1);
        });

        test('the running fight beats a stale login-time party zone and tier', async () => {
            const char = midBattleCharacter();
            // Logged in while the party was set to fly T0; it has since moved on
            char.partyInfo.party = { actionHrid: '/actions/combat/fly', difficultyTier: 0 };
            dataManagerMock.characterData = char;
            dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');
            dataManagerMock.getPartyMembers.mockReturnValue({ members: BATTLE_ROSTER, source: 'battle', updatedAt: 1 });
            dataManagerMock.getCurrentActions.mockReturnValue([
                { actionHrid: '/actions/combat/smelly_planet', difficultyTier: 2, isDone: false },
            ]);
            globalThis.GM_getValue = vi.fn((key) =>
                key === 'toolasha_profile_list' ? JSON.stringify(profiles(Date.now())) : null
            );

            const result = await constructExportObject();

            expect(result.difficultyTier).toBe(2);
            expect(JSON.stringify(result)).toContain('smelly_planet');
        });

        test('a one-member battle roster is a solo fight, not a party', async () => {
            dataManagerMock.characterData = midBattleCharacter();
            dataManagerMock.getCurrentCharacterId.mockReturnValue('char-mine');
            dataManagerMock.getPartyMembers.mockReturnValue({
                members: [BATTLE_ROSTER[0]],
                source: 'battle',
                updatedAt: 1,
            });

            const result = await constructExportObject();

            expect(result.importedPlayerPositions).toEqual([true, false, false, false, false]);
        });

        /** The simulator page: no live character, only the bridged one */
        function importBridged(character) {
            dataManagerMock.characterData = null;
            globalThis.GM_getValue = vi.fn((key) => {
                if (key === 'toolasha_init_character_data') return JSON.stringify(character);
                if (key === 'toolasha_profile_list') return JSON.stringify(profiles(Date.now()));
                return null;
            });
            return constructExportObject();
        }

        test('a bridged character whose slot map is empty mid-dungeon still seats itself, in that zone', async () => {
            const bridged = midBattleCharacter();
            bridged.partyInfo.party = { actionHrid: '/actions/combat/chimerical_den', difficultyTier: 1 };

            const result = await importBridged(bridged);

            expect(result.importedPlayerPositions).toEqual([true, false, false, false, false]);
            expect(result.playerIDs[0]).toBe('Me');
            expect(result.yourSlotIndex).toBe(1);
            expect(result.zone).toBe('/actions/combat/chimerical_den');
            expect(result.difficultyTier).toBe(1);
        });

        test('a bridged party that was disbanded is not imported', async () => {
            const bridged = partyCharacter();
            bridged.partyInfo.party.status = 'disbanded';

            const result = await importBridged(bridged);

            expect(result.importedPlayerPositions).toEqual([true, false, false, false, false]);
            expect(result.playerIDs[0]).toBe('Me');
            expect(result.profileWarnings).toEqual([]);
        });

        test('a bridged character keeps its own slot map and ignores the live roster', async () => {
            const bridged = partyCharacter();
            dataManagerMock.characterData = null; // simulator page: no current character
            dataManagerMock.getPartyMembers.mockReturnValue({ members: BATTLE_ROSTER, source: 'battle', updatedAt: 1 });
            globalThis.GM_getValue = vi.fn((key) => {
                if (key === 'toolasha_init_character_data') return JSON.stringify(bridged);
                if (key === 'toolasha_profile_list') return JSON.stringify(profiles(Date.now()));
                return null;
            });

            const result = await constructExportObject();

            expect(result.playerIDs[1]).toBe('Fresh');
            expect(result.playerIDs[2]).toBe('Shy');
            expect(result.profileWarnings).toEqual(
                expect.arrayContaining([expect.objectContaining({ name: 'Ghost' })])
            );
        });
    });
});

describe('own abilities export in slot order', () => {
    // combatUnit.combatAbilities carries no slot numbers; characterAbilities does (1-5 on the live
    // test server, 0 once unequipped). The kit below arrives in neither slot order nor reverse.
    const character = {
        character: { id: 'char-mine', name: 'Me' },
        characterSkills: [],
        combatUnit: {
            combatAbilities: [
                { abilityHrid: '/abilities/fireball', level: 30 },
                { abilityHrid: '/abilities/heal', level: 20 },
                { abilityHrid: '/abilities/invincible', level: 10 },
                { abilityHrid: '/abilities/ice_spear', level: 25 },
                { abilityHrid: '/abilities/poke', level: 5 },
            ],
        },
        characterAbilities: [
            { abilityHrid: '/abilities/invincible', slotNumber: 1 },
            { abilityHrid: '/abilities/poke', slotNumber: 2 },
            { abilityHrid: '/abilities/ice_spear', slotNumber: 3 },
            { abilityHrid: '/abilities/fireball', slotNumber: 4 },
            { abilityHrid: '/abilities/heal', slotNumber: 5 },
            { abilityHrid: '/abilities/scratch', slotNumber: 0 },
        ],
    };

    test('on the game page, special first and normals by slot', () => {
        const clientObj = { abilityDetailMap: { '/abilities/invincible': { isSpecialAbility: true } } };
        const player = constructSelfPlayer(character, clientObj);
        expect(player.abilities.map((a) => a.abilityHrid)).toEqual([
            '/abilities/invincible',
            '/abilities/poke',
            '/abilities/ice_spear',
            '/abilities/fireball',
            '/abilities/heal',
        ]);
    });

    test('your own Moo Pass goes with the export', () => {
        expect(constructSelfPlayer(character, null).mooPass).toBeUndefined();
        const passed = { ...character, mooPassBuffs: [{ typeHrid: '/buff_types/wisdom' }] };
        expect(constructSelfPlayer(passed, null).mooPass).toBe(true);
    });

    test('active combat scrolls go with the export, other personal buffs do not', () => {
        const buffs = [{ typeHrid: '/buff_types/wisdom' }, { typeHrid: '/buff_types/gathering' }];
        const scrolled = { ...character, personalActionTypeBuffsMap: { '/action_types/combat': buffs } };
        expect(constructSelfPlayer(scrolled, null).scrollBuffs).toEqual(['/buff_types/wisdom']);
        expect(constructSelfPlayer(character, null).scrollBuffs).toBeUndefined();
    });

    test('cross-domain, the slot-1 ability is the one taken as special', () => {
        const player = constructSelfPlayer(character, null);
        expect(player.abilities.map((a) => a.abilityHrid)).toEqual([
            '/abilities/invincible',
            '/abilities/poke',
            '/abilities/ice_spear',
            '/abilities/fireball',
            '/abilities/heal',
        ]);
    });

    test('without slot numbers the kit keeps the order it arrived in', () => {
        const player = constructSelfPlayer({ ...character, characterAbilities: [] }, null);
        expect(player.abilities.map((a) => a.abilityHrid)).toEqual([
            '/abilities/fireball',
            '/abilities/heal',
            '/abilities/invincible',
            '/abilities/ice_spear',
            '/abilities/poke',
        ]);
    });
});

describe('constructPartyPlayer drink classification', () => {
    const clientObj = {
        itemDetailMap: {
            // Neither name matches the '/drinks/' or 'coffee' heuristics; only the live-data category says drink
            '/items/wisdom_tea': { categoryHrid: '/item_categories/drink' },
            '/items/donut': { categoryHrid: '/item_categories/food' },
        },
    };
    const profile = (extra = {}) => ({
        characterID: 'char-a',
        characterName: 'A',
        profile: { characterSkills: [], wearableItemMap: {}, ...extra },
    });

    test('a party member consumable is a drink by its item category, not by its name', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        const battle = {
            players: [
                {
                    character: { id: 'char-a' },
                    combatConsumables: [{ itemHrid: '/items/wisdom_tea' }, { itemHrid: '/items/donut' }],
                },
            ],
        };
        const player = constructPartyPlayer(profile(), clientObj, battle);

        expect(player.drinks['/action_types/combat'][0]).toEqual({ itemHrid: '/items/wisdom_tea' });
        expect(player.food['/action_types/combat'][0]).toEqual({ itemHrid: '/items/donut' });
    });

    test('the trigger-map fallback classifies by category too', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        const player = constructPartyPlayer(
            profile({ consumableCombatTriggersMap: { '/items/wisdom_tea': [], '/items/donut': [] } }),
            clientObj,
            null
        );

        expect(player.drinks['/action_types/combat'][0]).toEqual({ itemHrid: '/items/wisdom_tea' });
        expect(player.food['/action_types/combat'][0]).toEqual({ itemHrid: '/items/donut' });
    });
});

describe("a teammate's kit: the newer of the last fight and their shared profile", () => {
    // The fight saw a Donut, Wisdom Tea and an auto-heal trigger; they have since swapped to Gummy and Coffee
    const battle = () => ({
        players: [
            {
                character: { id: 'char-a' },
                combatConsumables: [{ itemHrid: '/items/donut' }, { itemHrid: '/items/wisdom_tea' }],
                abilityCombatTriggersMap: { '/abilities/heal': [{ old: true }] },
                consumableCombatTriggersMap: { '/items/donut': [], '/items/wisdom_tea': [] },
            },
            // Another member with the same food, which must not leak into this one
            { character: { id: 'char-b' }, combatConsumables: [{ itemHrid: '/items/donut' }] },
        ],
    });
    const clientObj = {
        itemDetailMap: {
            '/items/wisdom_tea': { categoryHrid: '/item_categories/drink' },
            '/items/coffee': { categoryHrid: '/item_categories/drink' },
        },
    };
    const profile = (timestamp) => ({
        characterID: 'char-a',
        characterName: 'A',
        timestamp,
        profile: {
            characterSkills: [],
            wearableItemMap: {},
            abilityCombatTriggersMap: { '/abilities/heal': [{ new: true }] },
            consumableCombatTriggersMap: { '/items/gummy': [], '/items/coffee': [] },
        },
    });
    const kit = (player) => ({
        food: player.food['/action_types/combat'].map((slot) => slot.itemHrid),
        drinks: player.drinks['/action_types/combat'].map((slot) => slot.itemHrid),
        heal: player.triggerMap['/abilities/heal'],
    });

    afterEach(() => {
        delete dataManagerMock.battleDataReceivedAt;
    });

    test("a profile shared after the fight wins: food, drinks and triggers are the profile's", async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        dataManagerMock.battleData = battle();
        dataManagerMock.battleDataReceivedAt = 1_000;
        const player = constructPartyPlayer(profile(2_000), clientObj, dataManagerMock.battleData);
        expect(kit(player)).toEqual({
            food: ['/items/gummy', '', ''],
            drinks: ['/items/coffee', '', ''],
            heal: [{ new: true }],
        });
        expect(player.triggerMap['/items/donut']).toBeUndefined();
    });

    test('a fight after the profile still wins', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        dataManagerMock.battleData = battle();
        dataManagerMock.battleDataReceivedAt = 3_000;
        const player = constructPartyPlayer(profile(2_000), clientObj, dataManagerMock.battleData);
        expect(kit(player)).toEqual({
            food: ['/items/donut', '', ''],
            drinks: ['/items/wisdom_tea', '', ''],
            heal: [{ old: true }],
        });
    });

    test('an unknown time on either side keeps the fight first, as before', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        dataManagerMock.battleData = battle();
        dataManagerMock.battleDataReceivedAt = null;
        expect(kit(constructPartyPlayer(profile(2_000), clientObj, dataManagerMock.battleData)).food[0]).toBe(
            '/items/donut'
        );
        dataManagerMock.battleDataReceivedAt = 1_000;
        expect(kit(constructPartyPlayer(profile(undefined), clientObj, dataManagerMock.battleData)).food[0]).toBe(
            '/items/donut'
        );
        // A battle built elsewhere (a View Loadout) carries no time and keeps its kit
        expect(kit(constructPartyPlayer(profile(2_000), clientObj, battle())).food[0]).toBe('/items/donut');
    });

    test('a profile without a consumable trigger map keeps the fight, rather than exporting no kit', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        dataManagerMock.battleData = battle();
        dataManagerMock.battleDataReceivedAt = 1_000;
        const bare = profile(2_000);
        delete bare.profile.consumableCombatTriggersMap;
        expect(kit(constructPartyPlayer(bare, clientObj, dataManagerMock.battleData))).toMatchObject({
            food: ['/items/donut', '', ''],
            drinks: ['/items/wisdom_tea', '', ''],
        });
        // Nor does an empty one: it lists no kit either
        const empty = profile(2_000);
        empty.profile.consumableCombatTriggersMap = {};
        expect(kit(constructPartyPlayer(empty, clientObj, dataManagerMock.battleData))).toMatchObject({
            food: ['/items/donut', '', ''],
            drinks: ['/items/wisdom_tea', '', ''],
        });
    });

    test.each([
        ['what it lists', [{ itemHrid: '/items/coffee' }], ['', '', ''], ['/items/coffee', '', '']],
        ['nothing, when it lists none', [], ['', '', ''], ['', '', '']],
    ])("a newer profile's consumable list beats the fight: %s", async (_label, listed, food, drinks) => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        dataManagerMock.battleData = battle();
        dataManagerMock.battleDataReceivedAt = 1_000;
        const shared = profile(2_000);
        shared.profile.combatConsumables = listed;
        expect(kit(constructPartyPlayer(shared, clientObj, dataManagerMock.battleData))).toMatchObject({
            food,
            drinks,
        });
    });

    test("an empty list from a player who hides their gear leaves the fight's kit", async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        dataManagerMock.battleData = battle();
        dataManagerMock.battleDataReceivedAt = 1_000;
        const shared = profile(2_000);
        Object.assign(shared.profile, {
            combatConsumables: [],
            consumableCombatTriggersMap: {},
            hideWearableItems: true,
        });
        const own = kit(constructPartyPlayer(shared, clientObj, dataManagerMock.battleData));
        expect([...own.food, ...own.drinks].some(Boolean)).toBe(true);
    });

    test('with no battle the consumable list is read before the trigger map keys', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        const shared = profile(2_000);
        shared.profile.combatConsumables = [{ itemHrid: '/items/donut' }];
        expect(kit(constructPartyPlayer(shared, clientObj, null))).toMatchObject({
            food: ['/items/donut', '', ''],
            drinks: ['', '', ''],
        });
    });

    /** A simulator page's GM store: this character's battle slot, its stamp as the game tab wrote it */
    function simulatorPage(stamp) {
        const entries = {
            toolasha_init_character_data: JSON.stringify({ character: { id: 'me', name: 'me' } }),
            toolasha_init_character_data_meta: metaFor('me'),
            'toolasha_new_battle:me': JSON.stringify(battle()),
            'toolasha_new_battle:me_meta': JSON.stringify(stamp),
        };
        globalThis.GM_getValue = vi.fn((key, fallback) => (key in entries ? entries[key] : fallback));
    }

    test('on a simulator page a profile shared after the battle was received wins', async () => {
        const { constructPartyPlayer, getBattleData } = await import('./combat-sim-export.js');
        const receivedAt = Date.now() - 3_600_000;
        // Rewritten just now when the simulator opened: the write time must not make the old fight new
        simulatorPage({ characterId: 'me', characterName: 'me', writtenAt: Date.now(), battleReceivedAt: receivedAt });
        expect(kit(constructPartyPlayer(profile(receivedAt + 60_000), clientObj, getBattleData())).food[0]).toBe(
            '/items/gummy'
        );
        expect(kit(constructPartyPlayer(profile(receivedAt - 60_000), clientObj, getBattleData())).food[0]).toBe(
            '/items/donut'
        );
    });

    test('a stamp from an older build (no receipt time) keeps the battle first, whatever its write time', async () => {
        const { constructPartyPlayer, getBattleData } = await import('./combat-sim-export.js');
        simulatorPage({ characterId: 'me', characterName: 'me', writtenAt: Date.now() - 3_600_000 });
        expect(kit(constructPartyPlayer(profile(Date.now()), clientObj, getBattleData())).food[0]).toBe('/items/donut');
    });
});

describe('slottedTalismans in the export', async () => {
    const { SLOTTED_TALISMANS, UNSLOTTED_TALISMANS } = await import('../../__fixtures__/talisman-3a-30404.js');
    const { constructPartyPlayer } = await import('./combat-sim-export.js');
    const selfCharacter = (extra = {}) => ({
        character: { id: 'char-mine', name: 'Me' },
        characterSkills: [],
        ...extra,
    });
    const slotted = SLOTTED_TALISMANS.map(({ id: _id, ...row }) => row);

    test('exports only the slotted combat talismans, sorted by slot, without ids', () => {
        const skillingSlotted = {
            id: 3001,
            talismanTypeHrid: '/talisman_types/skilling',
            modifiers: [{ hrid: '/talisman_modifiers/milking_speed', grade: 3 }],
            slotIndex: 4,
        };
        const owned = [SLOTTED_TALISMANS[2], ...UNSLOTTED_TALISMANS, skillingSlotted, SLOTTED_TALISMANS[0]];
        owned.push(SLOTTED_TALISMANS[1]);
        const player = constructSelfPlayer(selfCharacter({ characterTalismans: owned }), null);

        expect(player.player.slottedTalismans.map((t) => t.slotIndex)).toEqual([1, 2, 3]);
        expect(player.player.slottedTalismans).toEqual(slotted);
        expect(JSON.stringify(player.player.slottedTalismans)).not.toContain('skilling');
    });

    test('a character with talismans loaded but none slotted exports an empty list', () => {
        const player = constructSelfPlayer(selfCharacter({ characterTalismans: UNSLOTTED_TALISMANS }), null);
        expect(player.player.slottedTalismans).toEqual([]);
        expect(constructSelfPlayer(selfCharacter({ characterTalismans: [] }), null).player.slottedTalismans).toEqual(
            []
        );
    });

    test('talismans that were never delivered leave the field out', () => {
        expect('slottedTalismans' in constructSelfPlayer(selfCharacter(), null).player).toBe(false);
    });

    test("a party member's shared talismans are exported the same way", () => {
        const profile = (slottedTalismans) => ({
            characterID: 'char-a',
            characterName: 'A',
            profile: { characterSkills: [], wearableItemMap: {}, slottedTalismans },
        });
        const shared = [
            slotted[2],
            slotted[0],
            { talismanTypeHrid: '/talisman_types/skilling', modifiers: [{ hrid: '/x', grade: 1 }], slotIndex: 2 },
            { talismanTypeHrid: '/talisman_types/combat', modifiers: [{ hrid: '/y', grade: 1 }], slotIndex: 0 },
        ];
        expect(constructPartyPlayer(profile(shared), null, null).player.slottedTalismans).toEqual([
            slotted[0],
            slotted[2],
        ]);
        expect(constructPartyPlayer(profile([]), null, null).player.slottedTalismans).toEqual([]);
        expect('slottedTalismans' in constructPartyPlayer(profile(undefined), null, null).player).toBe(false);
    });
});

describe('party abilities export in slot order', () => {
    // A shared profile's rows carry slotNumber; the sim casts in array order, so the rows must be
    // put in slot order as the self path and the in-house sim adapter do.
    const profile = (rows) => ({
        characterID: 'char-a',
        characterName: 'A',
        profile: { characterSkills: [], wearableItemMap: {}, equippedAbilities: rows },
    });
    const rows = [
        { abilityHrid: '/abilities/fireball', level: 30, slotNumber: 4 },
        { abilityHrid: '/abilities/heal', level: 20, slotNumber: 5 },
        { abilityHrid: '/abilities/invincible', level: 10, slotNumber: 1 },
        { abilityHrid: '/abilities/ice_spear', level: 25, slotNumber: 3 },
        { abilityHrid: '/abilities/poke', level: 5, slotNumber: 2 },
    ];

    test('with the detail map, special first and normals by slot', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        const clientObj = { abilityDetailMap: { '/abilities/invincible': { isSpecialAbility: true } } };
        expect(constructPartyPlayer(profile(rows), clientObj, null).abilities).toEqual([
            { abilityHrid: '/abilities/invincible', level: 10 },
            { abilityHrid: '/abilities/poke', level: 5 },
            { abilityHrid: '/abilities/ice_spear', level: 25 },
            { abilityHrid: '/abilities/fireball', level: 30 },
            { abilityHrid: '/abilities/heal', level: 20 },
        ]);
    });

    test('cross-domain, the slot-1 ability is the one taken as special', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        expect(constructPartyPlayer(profile(rows), null, null).abilities.map((a) => a.abilityHrid)).toEqual([
            '/abilities/invincible',
            '/abilities/poke',
            '/abilities/ice_spear',
            '/abilities/fireball',
            '/abilities/heal',
        ]);
    });

    test('a special in slot 0 still leads the cross-domain fallback', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        const zeroBased = [
            { abilityHrid: '/abilities/fireball', level: 30, slotNumber: 3 },
            { abilityHrid: '/abilities/poke', level: 5, slotNumber: 1 },
            { abilityHrid: '/abilities/invincible', level: 10, slotNumber: 0 },
            { abilityHrid: '/abilities/heal', level: 20, slotNumber: 4 },
            { abilityHrid: '/abilities/ice_spear', level: 25, slotNumber: 2 },
        ];
        expect(constructPartyPlayer(profile(zeroBased), null, null).abilities.map((a) => a.abilityHrid)).toEqual([
            '/abilities/invincible',
            '/abilities/poke',
            '/abilities/ice_spear',
            '/abilities/fireball',
            '/abilities/heal',
        ]);
    });

    test('rows without slot numbers keep their order, after slotted ones', async () => {
        const { constructPartyPlayer } = await import('./combat-sim-export.js');
        const clientObj = { abilityDetailMap: {} };
        const mixed = [
            { abilityHrid: '/abilities/fireball', level: 30 },
            { abilityHrid: '/abilities/heal', level: 20, slotNumber: 3 },
            { abilityHrid: '/abilities/poke', level: 5 },
            { abilityHrid: '/abilities/ice_spear', level: 25, slotNumber: 2 },
        ];
        expect(constructPartyPlayer(profile(mixed), clientObj, null).abilities.map((a) => a.abilityHrid)).toEqual([
            '',
            '/abilities/ice_spear',
            '/abilities/heal',
            '/abilities/fireball',
            '/abilities/poke',
        ]);
    });
});

describe('requestFreshBattle on a simulator page', () => {
    afterEach(() => {
        delete globalThis.GM_setValue;
        vi.useRealTimers();
    });

    test.each([
        ['a game tab answers', true],
        ['no game tab answers', false],
    ])('%s', async (_name, answers) => {
        vi.useFakeTimers();
        const store = { toolasha_init_character_data: JSON.stringify({ character: { id: 'c1' } }) };
        globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        globalThis.GM_setValue = vi.fn((k, v) => {
            store[k] = v;
            if (answers && k === 'toolasha_new_battle_request') {
                store['toolasha_new_battle:c1'] = JSON.stringify({ battleId: 9 });
                store['toolasha_new_battle:c1_meta'] = metaFor('c1');
            }
        });

        const asked = requestFreshBattle();
        await vi.advanceTimersByTimeAsync(6000);

        await expect(asked).resolves.toBe(answers);
        expect(JSON.parse(store.toolasha_new_battle_request)).toMatchObject({ characterId: 'c1' });
        expect(getBattleData()).toEqual(answers ? { battleId: 9 } : null);
    });
});
