/** @vitest-environment happy-dom
 *
 * The Belt's talisman rows in the Combat Sim editor are editable. The worst outcome is the edit landing on the wrong
 * player (a party member's edit on the local player), or an edit the engine does not see. Each is checked here.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    gameData: null,
    slotted: [],
    testServer: true,
    exports: [],
    imports: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { character: { id: 'me', name: 'Me' } },
        getCurrentCharacterId: () => 'me',
        getCurrentActions: () => [],
        getInitClientData: () => ({}),
        getItemDetails: () => null,
        getHouseRooms: () => null,
        getLearnedAbilities: () => [],
        getSkills: () => null,
        getEquipment: () => new Map(),
        getPartyMembers: () => ({ members: [], source: 'none', updatedAt: null }),
        getSlottedTalismans: () => game.slotted.map((t) => structuredClone(t)),
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => game.gameData,
    buildAllPlayerDTOs: async () => null,
    buildPlayerDTO: () => null,
    parseShykaiImport: (text, clientData) => {
        game.imports.push({ text, clientData });
        return null;
    },
    buildShykaiExportPlayer: (dto, name, clientData) => {
        game.exports.push({ name, clientData });
        return { name, dto };
    },
    applyLoadoutSnapshotToDTO: () => false,
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 20,
    applyGuildBuffLevel: (buffs) => buffs,
    readGuildShrineLevels: () => ({}),
    readGuildShrineCaps: () => ({}),
    readGuildShrineSnapshot: () => ({ levels: {}, capturedAt: null, hydrated: false }),
    recomputeLevelGapDebuffs: () => {},
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], resolveEquipment: () => [] },
}));
vi.mock('../../utils/character-key.js', () => ({
    readScoped: async (_base, _store, defaultValue = null) => defaultValue,
    writeScoped: async () => {},
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({ getAllSnapshots: () => [], getSnapshotById: () => null, resolveEquipment: () => [] }),
}));
vi.mock('../../utils/view-loadout.js', () => ({
    VIEW_LOADOUT_CONTEXT: { Party: 'party', GuildTrial: 'guild_trial' },
    isViewLoadoutAvailable: () => false,
    onPartyLoadoutsRestored: () => () => {},
    getLoadout: () => null,
    fetchLoadout: async () => null,
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => game.testServer,
}));

const { SimEditor } = await import('./sim-editor.js');
const { default: Player } = await import('./engine/player.js');
const { setGameData } = await import('./engine/game-data.js');
const { BELT_ITEMS, TALISMAN_ENHANCEMENT_TABLE } = await import('../../__fixtures__/talisman-bonuses.js');
const { COMBAT_MODIFIER_DETAILS } = await import('../../__fixtures__/talisman-combat-modifiers.js');

const BELT = '/equipment_types/belt';
const ARMOR = '/talisman_modifiers/armor';
const HASTE = '/talisman_modifiers/ability_haste';
const SKILLING = '/talisman_modifiers/milking_speed';
const worn = (talismans) => talismans.map((t) => ({ ...t, id: 1, talismanTypeHrid: '/talisman_types/combat' }));

const emptyDTO = (hrid) => ({
    hrid,
    equipment: {},
    food: [null, null, null],
    drinks: [null, null, null],
    abilities: [null, null, null, null, null],
    houseRooms: {},
    communityBuffLevels: {},
    attackLevel: 1,
    meleeLevel: 1,
    rangedLevel: 1,
    magicLevel: 1,
    defenseLevel: 1,
    staminaLevel: 1,
    intelligenceLevel: 1,
});

function dtoWith(hrid, beltHrid, talismans, level = 0) {
    const dto = emptyDTO(hrid);
    if (beltHrid) dto.equipment[BELT] = { hrid: beltHrid, enhancementLevel: level };
    if (talismans) dto.talismans = talismans;
    return dto;
}

function open(dtos) {
    const el = document.createElement('div');
    document.body.append(el);
    const editor = new SimEditor({ editorEl: el });
    editor.importPlayers(
        dtos,
        dtos.map((d) => d.hrid)
    );
    editor._activeEditPlayer = 'player1';
    editor.renderEditor();
    return { el, editor };
}

const rows = (el) => [...el.querySelectorAll('[data-talisman-type]')];
const pick = (select, value) => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
};

beforeEach(() => {
    document.body.innerHTML = '';
    game.testServer = true;
    game.slotted = [];
    game.gameData = {
        itemDetailMap: {
            ...BELT_ITEMS,
            '/items/test_body': { name: 'Body', equipmentDetail: { type: '/equipment_types/body' } },
        },
        abilityDetailMap: {},
        houseRoomDetailMap: {},
        enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
        talismanModifierDetailMap: {
            ...COMBAT_MODIFIER_DETAILS,
            [SKILLING]: {
                hrid: SKILLING,
                name: 'Milking Speed',
                talismanTypeHrid: '/talisman_types/skilling',
                targetHrid: '/talisman_modifier_targets/noncombat_stat',
                keys: ['MilkingSpeed'],
                isPercent: true,
                gradeValues: [0.03, 0.045, 0.06, 0.075, 0.09, 0.12],
            },
        },
        talismanInfo: { maxGrade: 6, maxModifierCount: 4 },
        talismansEnabled: true,
    };
});

describe('editable belt talismans', () => {
    test('a large belt with three talismans, a duplicate type across them and a G6, seeded from the player', () => {
        const { el } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([
                    { slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 6 }] },
                    { slotIndex: 2, modifiers: [{ hrid: ARMOR, grade: 2 }] },
                    { slotIndex: 3, modifiers: [{ hrid: HASTE, grade: 1 }] },
                ])
            ),
        ]);
        expect(rows(el).map((s) => s.querySelector('option[selected]').value)).toEqual([ARMOR, ARMOR, HASTE]);
        expect(
            [...el.querySelectorAll('[data-talisman-grade]')].map((s) => s.querySelector('option[selected]').value)
        ).toEqual(['6', '2', '1']);
        expect(el.querySelector('[data-talisman-value="1:0"]').textContent).toBe('+9.6');
        expect(el.querySelectorAll('[data-talisman-add]')).toHaveLength(3);
    });

    test('no belt, and a belt off the test server, show no talisman rows', () => {
        expect(open([dtoWith('player1', null, null)]).el.querySelector('[data-talisman-reset]')).toBeNull();
        // Off the test server the live payload says talismans are off (buildGameDataPayload follows the host)
        game.testServer = false;
        game.gameData = { ...game.gameData, talismansEnabled: false };
        const { el } = open([dtoWith('player1', '/items/large_talisman_belt', null)]);
        expect(el.querySelector('[data-talisman-reset]')).toBeNull();
    });

    test("a live client shows the rows when the editor's game data has talismans (test-server rules)", () => {
        game.testServer = false;
        const { el } = open([dtoWith('player1', '/items/large_talisman_belt', null)]);
        expect(el.querySelector('[data-talisman-reset]')).not.toBeNull();
    });

    test("Export and Import read the editor's own game data (the test-server rules overlay), not the page's", async () => {
        game.testServer = false;
        game.exports.length = 0;
        const overlay = { testRulesPreview: { baseVersionTimestamp: 'a', targetVersionTimestamp: 'b' } };
        const el = document.createElement('div');
        document.body.append(el);
        const editor = new SimEditor({ editorEl: el, gameDataSource: () => overlay });
        editor.importPlayers([dtoWith('player1', '/items/large_talisman_belt', null)], ['player1']);
        editor._activeEditPlayer = 'player1';
        editor.renderEditor();
        vi.stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
        try {
            el.querySelector('#mwi-csim-export-btn').click();
            await vi.waitFor(() => expect(game.exports).toHaveLength(1));
        } finally {
            vi.unstubAllGlobals();
        }
        expect(game.exports[0].clientData).toBe(overlay);

        // Import reads a paste against the same data, so a preview talisman or test-server item survives it
        game.imports.length = 0;
        el.querySelector('#mwi-csim-import-text').value = '{"player":{}}';
        el.querySelector('#mwi-csim-import-go').click();
        expect(game.imports).toHaveLength(1);
        expect(game.imports[0].clientData).toBe(overlay);
    });

    test('an empty slot can be given a talisman; a fresh line offers no type already on that talisman', () => {
        const { el, editor } = open([dtoWith('player1', '/items/medium_talisman_belt', null)]);
        expect(el.querySelectorAll('[data-talisman-add]')).toHaveLength(2);
        el.querySelector('[data-talisman-add="2"]').click();
        const dto = editor.getEditedDTOs().player1;
        expect(dto.talismans).toHaveLength(1);
        expect(dto.talismans[0].slotIndex).toBe(2);
        expect(dto.talismans[0].modifiers).toHaveLength(1);
        el.querySelector('[data-talisman-add="2"]').click();
        const types = editor.getEditedDTOs().player1.talismans[0].modifiers.map((m) => m.hrid);
        expect(new Set(types).size).toBe(2);
        // the type list of the first line leaves out the type the second line holds
        const first = rows(el)[0];
        expect([...first.options].map((o) => o.value)).not.toContain(types[1]);
    });

    test('four lines is the limit', () => {
        const { el, editor } = open([dtoWith('player1', '/items/small_talisman_belt', null)]);
        for (let i = 0; i < 6; i++) el.querySelector('[data-talisman-add="1"]')?.click();
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers).toHaveLength(4);
        expect(el.querySelector('[data-talisman-add="1"]').disabled).toBe(true);
    });

    test('changing type and grade edits dto.talismans and the shown value follows the belt power', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 1 }] }])
            ),
        ]);
        pick(el.querySelector('[data-talisman-grade="1:0"]'), '6');
        pick(el.querySelector('[data-talisman-type="1:0"]'), HASTE);
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers).toEqual([{ hrid: HASTE, grade: 6 }]);
        // Ability Haste G6 = 4, scaled by the +0 large belt (power 0.2)
        expect(el.querySelector('[data-talisman-value="1:0"]').textContent).toBe('+4.8');
        // belt level rescales the shown value without losing the lines
        const level = el.querySelector('input[data-enhance-slot="/equipment_types/belt"]');
        level.value = '10';
        level.dispatchEvent(new Event('change', { bubbles: true }));
        expect(el.querySelector('[data-talisman-value="1:0"]').textContent).toBe('+5.03');
    });

    test('a belt swapped to fewer slots hides the extra slot but keeps it; the engine ignores it', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([
                    { slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 1 }] },
                    { slotIndex: 3, modifiers: [{ hrid: ARMOR, grade: 6 }] },
                ])
            ),
        ]);
        const dto = editor.getEditedDTOs().player1;
        dto.equipment[BELT] = { hrid: '/items/small_talisman_belt', enhancementLevel: 0 };
        editor.renderEditor();
        expect(rows(el)).toHaveLength(1);
        expect(editor.getEditedDTOs().player1.talismans).toHaveLength(2);
        setGameData({ ...game.gameData, talismansEnabled: true });
        const player = Player.createFromDTO({ ...editor.getEditedDTOs().player1, food: [], drinks: [] });
        player.updateCombatDetails();
        // only the slot-1 G1 armor line (small belt power 0.1) counts
        expect(player.combatDetails.combatStats.armor).toBeCloseTo(COMBAT_MODIFIER_DETAILS[ARMOR].gradeValues[0] * 1.1);
    });

    test('an edit reaches the engine like a real talisman: G6 armor on two talismans adds', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 6 }] }])
            ),
        ]);
        el.querySelector('[data-talisman-add="2"]').click();
        pick(el.querySelector('[data-talisman-type="2:0"]'), ARMOR);
        pick(el.querySelector('[data-talisman-grade="2:0"]'), '6');
        setGameData({ ...game.gameData, talismansEnabled: true });
        const player = Player.createFromDTO({ ...editor.getEditedDTOs().player1, food: [], drinks: [] });
        player.updateCombatDetails();
        const g6 = COMBAT_MODIFIER_DETAILS[ARMOR].gradeValues[5];
        expect(player.combatDetails.combatStats.armor).toBeCloseTo(g6 * 2 * 1.2);
    });

    test('removing a line leaves a talisman with no lines; a skilling line already on the talisman is kept', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([
                    {
                        slotIndex: 1,
                        modifiers: [
                            { hrid: SKILLING, grade: 3 },
                            { hrid: ARMOR, grade: 1 },
                        ],
                    },
                ])
            ),
        ]);
        expect(rows(el)[0].querySelector('option[selected]').value).toBe(SKILLING);
        // a skilling talisman gets no combat lines and its type is not editable, but it can be graded and emptied
        expect(rows(el)[0].disabled).toBe(true);
        expect(el.querySelector('[data-talisman-add="1"]').disabled).toBe(true);
        expect(el.querySelector('[data-talisman-grade="1:0"]').disabled).toBe(false);
        el.querySelector('[data-talisman-remove="1:1"]').click();
        el.querySelector('[data-talisman-remove="1:0"]').click();
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers).toEqual([]);
        expect(el.textContent).toContain('No lines');
    });

    test('editing a party member changes that member only', () => {
        const mine = dtoWith(
            'player1',
            '/items/large_talisman_belt',
            worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 1 }] }])
        );
        const theirs = dtoWith(
            'player2',
            '/items/large_talisman_belt',
            worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 1 }] }])
        );
        const { el, editor } = open([mine, theirs]);

        editor._activeEditPlayer = 'player2';
        editor.renderEditor();
        pick(el.querySelector('[data-talisman-grade="1:0"]'), '5');
        const dtos = editor.getEditedDTOs();
        expect(dtos.player2.talismans[0].modifiers[0].grade).toBe(5);
        expect(dtos.player1.talismans[0].modifiers[0].grade).toBe(1);
    });

    test("Reset to Current restores the player's own talismans, per player, and the label notes the edit", () => {
        const start = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 4 }] }]);
        const { el, editor } = open([
            dtoWith('player1', '/items/large_talisman_belt', start),
            dtoWith('player2', null, null),
        ]);
        expect(el.querySelector('[data-talisman-reset]').disabled).toBe(true);
        pick(el.querySelector('[data-talisman-grade="1:0"]'), '6');
        expect(editor.generateSimLabel('player1')).toContain('Talismans');
        expect(el.querySelector('[data-talisman-reset]').disabled).toBe(false);
        el.querySelector('[data-talisman-reset]').click();
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers[0].grade).toBe(4);
        expect(editor.generateSimLabel('player1')).not.toContain('Talismans');
        // a player who started with none gets none back
        el.querySelector('[data-talisman-add="1"]');
    });

    test('the live self follows talismans changed in game until they are edited; Reset brings the live ones', () => {
        const start = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 2 }] }]);
        game.slotted = start;
        const { el, editor } = open([dtoWith('player1', '/items/large_talisman_belt', start)]);
        editor._selfHrid = 'player1';
        // not edited: a change in game moves both copies, so it is not read as an edit
        game.slotted = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 5 }] }]);
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers[0].grade).toBe(5);
        expect(editor.generateSimLabel('player1')).not.toContain('Talismans');
        // edited: the edit stays, Reset is enabled and brings the live set
        editor.renderEditor();
        pick(el.querySelector('[data-talisman-grade="1:0"]'), '3');
        game.slotted = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 6 }] }]);
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers[0].grade).toBe(3);
        el.querySelector('[data-talisman-reset]').click();
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers[0].grade).toBe(6);
    });

    test('Reset is enabled when the live talismans differ from the shown ones even with no edit', () => {
        const start = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 2 }] }]);
        game.slotted = start;
        const { el, editor } = open([dtoWith('player1', '/items/large_talisman_belt', start)]);
        editor._selfHrid = 'player1';
        pick(el.querySelector('[data-talisman-grade="1:0"]'), '4');
        el.querySelector('[data-talisman-reset]').click();
        expect(el.querySelector('[data-talisman-reset]').disabled).toBe(true);
        // game changes while the editor is not synced: the shown set differs from live
        game.slotted = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 1 }] }]);
        editor._redrawTalismans(el.querySelector('[data-talisman-section]'), editor._editedDTOs.player1);
        expect(el.querySelector('[data-talisman-reset]').disabled).toBe(false);
    });

    test('a what-if set loaded with the live self (Party Finder load) survives the first sync', () => {
        game.slotted = worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 2 }] }]);
        const whatIf = dtoWith(
            'player1',
            '/items/large_talisman_belt',
            worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 6 }] }])
        );
        const el = document.createElement('div');
        document.body.append(el);
        const editor = new SimEditor({ editorEl: el });
        editor.loadParty([whatIf], ['Me'], { selfIsLive: true });
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers[0].grade).toBe(6);
        expect(editor.generateSimLabel('player1')).toContain('Talismans');
        expect(editor._originalDTOs.player1.talismans[0].modifiers[0].grade).toBe(2);
    });

    test('a redraw with no game data keeps the rows instead of blanking them', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 2 }] }])
            ),
        ]);
        const box = el.querySelector('[data-talisman-section]');
        game.gameData = null;
        editor._redrawTalismans(box, editor._editedDTOs.player1);
        expect(box.querySelectorAll('[data-talisman-type]')).toHaveLength(1);
    });

    test('a player built with no talismans field loads and resets to none', () => {
        const { el, editor } = open([dtoWith('player1', '/items/small_talisman_belt', null)]);
        el.querySelector('[data-talisman-add="1"]').click();
        el.querySelector('[data-talisman-reset]').click();
        expect(editor.getEditedDTOs().player1.talismans).toBeUndefined();
        expect(el.querySelectorAll('[data-talisman-type]')).toHaveLength(0);
    });

    test('junk in a saved list (not an array, null records, lines without a hrid) does not break the rows', () => {
        for (const talismans of [
            'x',
            [null, 5],
            [{ slotIndex: 1, modifiers: 'x' }],
            [{ slotIndex: 1, modifiers: [{}] }],
        ]) {
            const { el } = open([dtoWith('player1', '/items/large_talisman_belt', talismans)]);
            expect(el.querySelector('[data-talisman-reset]')).toBeTruthy();
            document.body.innerHTML = '';
        }
    });
});

describe('applyTalismans (a set from the Talisman lines ranking)', () => {
    // A planner's set carries an orb cost on its records; none of it may reach the sim player
    const set = [
        { slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 3 }], cost: { orbs: 12 } },
        {
            slotIndex: 2,
            modifiers: [
                { hrid: ARMOR, grade: 3 },
                { hrid: HASTE, grade: 3 },
            ],
            cost: { orbs: 30 },
        },
    ];

    test('writes the set to the named player, redraws the Belt rows and strips the planner fields', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 1, modifiers: [{ hrid: HASTE, grade: 1 }] }])
            ),
            dtoWith(
                'player2',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 3, modifiers: [{ hrid: HASTE, grade: 2 }] }])
            ),
        ]);
        // The player on screen is not the one written to: found by hrid, not by what is shown
        expect(editor.applyTalismans('player2', set)).toEqual({ ok: true, slots: 3 });
        const dtos = editor.getEditedDTOs();
        expect(dtos.player2.talismans).toEqual([
            { slotIndex: 1, modifiers: [{ hrid: ARMOR, grade: 3 }] },
            {
                slotIndex: 2,
                modifiers: [
                    { hrid: ARMOR, grade: 3 },
                    { hrid: HASTE, grade: 3 },
                ],
            },
        ]);
        expect(JSON.stringify(dtos.player2.talismans)).not.toContain('cost');
        expect(dtos.player1.talismans.map((t) => t.slotIndex)).toEqual([1]);
        // Slot 3 held a talisman the set does not fill: it is emptied (the set replaces the belt's talismans)
        expect(dtos.player2.talismans.find((t) => t.slotIndex === 3)).toBeUndefined();
        // Player 1 is the one drawn: its rows are untouched
        expect(rows(el)).toHaveLength(1);
        // Switching to the written player shows the new rows, the same path a hand edit takes
        editor.showPlayer('player2');
        expect(rows(el).map((s) => s.querySelector('option[selected]').value)).toEqual([ARMOR, ARMOR, HASTE]);
        // Roster saves and export read the same list
        expect(editor.getEditedDTOs().player2.talismans).toHaveLength(2);
    });

    test('an unknown player, no belt, and a set bigger than the belt are refused without writing', () => {
        const { editor } = open([
            dtoWith('player1', '/items/small_talisman_belt', null),
            dtoWith('player2', null, null),
        ]);
        expect(editor.applyTalismans('player9', set)).toEqual({ ok: false, reason: 'no_player' });
        expect(editor.applyTalismans('player2', set)).toMatchObject({ ok: false, reason: 'no_belt' });
        expect(editor.applyTalismans('player1', set)).toMatchObject({ ok: false, reason: 'too_many_slots', slots: 1 });
        expect(editor.getEditedDTOs().player1.talismans).toBeUndefined();
        expect(editor.getEditedDTOs().player2.talismans).toBeUndefined();
    });

    test("the written list is the engine's: the lines add like a hand-edited set", () => {
        const { editor } = open([dtoWith('player1', '/items/large_talisman_belt', null)]);
        editor.applyTalismans('player1', set);
        const dto = editor.getEditedDTOs().player1;
        // Not the same array as the set handed in: a later edit of one never moves the other
        expect(dto.talismans[0]).not.toBe(set[0]);
        dto.talismans[0].modifiers[0].grade = 6;
        expect(set[0].modifiers[0].grade).toBe(3);
    });
});

describe('applyBuild (a build from the Best build section)', () => {
    test('writes every field of the build to the named player, drops what it has not, and shares nothing', () => {
        const { editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 1, modifiers: [{ hrid: HASTE, grade: 1 }] }])
            ),
            dtoWith('player2', null, null),
        ]);
        const before = structuredClone(editor.getEditedDTOs().player2);
        const { talismans: _talismans, ...rest } = structuredClone(editor.getEditedDTOs().player1);
        const build = { ...rest, hrid: 'someone', attackLevel: 77, food: [{ hrid: '/items/donut', triggers: null }] };
        expect(editor.applyBuild('player1', build)).toEqual({ ok: true });
        const dto = editor.getEditedDTOs().player1;
        expect(dto).toEqual({ ...build, hrid: 'player1' });
        dto.food[0].hrid = '/items/cake';
        expect(build.food[0].hrid).toBe('/items/donut');
        expect(editor.getEditedDTOs().player2).toEqual(before);
        expect(editor.applyBuild('player9', build)).toEqual({ ok: false, reason: 'no_player' });
    });
});

describe('compact talisman layout', () => {
    const TWO = [
        { hrid: ARMOR, grade: 1 },
        { hrid: HASTE, grade: 2 },
    ];

    test('a three-slot belt draws three side-by-side columns, a one-slot belt one', () => {
        const three = open([dtoWith('player1', '/items/large_talisman_belt', null)]);
        expect(three.el.querySelectorAll('[data-talisman-card]')).toHaveLength(3);
        expect(three.el.querySelector('.mwi-tal-grid').getAttribute('style')).toContain('--tal-cols:3');
        document.body.innerHTML = '';
        const one = open([dtoWith('player1', '/items/small_talisman_belt', null)]);
        expect(one.el.querySelectorAll('[data-talisman-card]')).toHaveLength(1);
        expect(one.el.querySelector('.mwi-tal-grid').getAttribute('style')).toContain('--tal-cols:1');
        expect(one.el.textContent).not.toContain('could not be drawn');
    });

    test('a line carries its full name in the select title; x and + line edit dto.talismans', () => {
        const { el, editor } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([
                    { slotIndex: 1, modifiers: TWO },
                    { slotIndex: 2, modifiers: [{ hrid: ARMOR, grade: 3 }] },
                ])
            ),
        ]);
        const card = el.querySelector('[data-talisman-card="1"]');
        expect(card.querySelectorAll('.mwi-tal-line')).toHaveLength(2);
        expect(card.querySelector('[data-talisman-type="1:0"]').title).toBe(COMBAT_MODIFIER_DETAILS[ARMOR].name);
        card.querySelector('[data-talisman-remove="1:0"]').click();
        expect(editor.getEditedDTOs().player1.talismans[0].modifiers).toEqual([{ hrid: HASTE, grade: 2 }]);
        el.querySelector('[data-talisman-card="2"] [data-talisman-add="2"]').click();
        expect(editor.getEditedDTOs().player1.talismans[1].modifiers).toHaveLength(2);
        // each "+ line" sits inside its own card
        expect(el.querySelectorAll('[data-talisman-card] [data-talisman-add]')).toHaveLength(3);
        expect(el.textContent).not.toContain('could not be drawn');
    });

    test('a skilling talisman card keeps its disabled type select and disabled + line', () => {
        const { el } = open([
            dtoWith(
                'player1',
                '/items/large_talisman_belt',
                worn([{ slotIndex: 1, modifiers: [{ hrid: SKILLING, grade: 3 }] }])
            ),
        ]);
        const select = el.querySelector('[data-talisman-type="1:0"]');
        expect(select.disabled).toBe(true);
        expect(select.title).toContain('Skilling talismans');
        expect(el.querySelector('[data-talisman-add="1"]').disabled).toBe(true);
    });
});

describe('Belt equipment row', () => {
    const beltRow = (el) =>
        [...el.querySelectorAll('[data-equipment-slot]')].find((b) => b.dataset.equipmentSlot === BELT);

    test('is absent where the game has no belt items, present where it does', () => {
        game.gameData.itemDetailMap = {
            '/items/test_body': { name: 'Body', equipmentDetail: { type: '/equipment_types/body' } },
        };
        expect(beltRow(open([dtoWith('player1', null, null)]).el)).toBeUndefined();
        document.body.innerHTML = '';
        game.gameData.itemDetailMap = { ...BELT_ITEMS };
        expect(beltRow(open([dtoWith('player1', null, null)]).el)).toBeTruthy();
    });

    test('shows when the build already holds a belt, even with no belt items in the data', () => {
        game.gameData.itemDetailMap = {};
        const { el } = open([dtoWith('player1', '/items/large_talisman_belt', null)]);
        expect(beltRow(el)).toBeTruthy();
        expect(el.textContent).not.toContain('could not be drawn');
    });
});

describe('run label for a belt saved under its old hrid', () => {
    test('names the belt by the name the game lists now, and a re-pick of the same belt is no change', async () => {
        const { RENAMED_BELT_ITEMS } = await import('../../__fixtures__/talisman-bonuses.js');
        game.gameData.itemDetailMap = { ...RENAMED_BELT_ITEMS };
        const { editor } = open([dtoWith('player1', '/items/large_talisman_belt', null, 5)]);
        const edited = editor._editedDTOs.player1;
        edited.equipment[BELT] = { hrid: '/items/dragon_belt', enhancementLevel: 5 };
        expect(editor.generateSimLabel('player1')).toContain("Orion's Belt \u2192 Dragon Belt");
        expect(editor.generateSimLabel('player1')).not.toContain('large_talisman_belt');
        // The same belt picked again under its new hrid, one level up: a level change, not a swap
        edited.equipment[BELT] = { hrid: '/items/orions_belt', enhancementLevel: 6 };
        expect(editor.generateSimLabel('player1')).toContain('Belt +5\u2192+6');
        expect(editor.generateSimLabel('player1')).not.toContain('\u2192 Orion');
    });
});

describe('Belt row icon for a belt saved under its old hrid', () => {
    test('takes the artwork of the belt the game lists now', async () => {
        const { RENAMED_BELT_ITEMS } = await import('../../__fixtures__/talisman-bonuses.js');
        game.gameData.itemDetailMap = { ...RENAMED_BELT_ITEMS };
        const { el } = open([dtoWith('player1', '/items/large_talisman_belt', null, 2)]);
        const icons = [...el.querySelectorAll('[data-sim-item-icon]')].map((i) => i.getAttribute('data-sim-item-icon'));
        expect(icons).toContain('/items/orions_belt');
        expect(icons).not.toContain('/items/large_talisman_belt');
        expect(el.textContent).toContain("Orion's Belt");
    });
});
