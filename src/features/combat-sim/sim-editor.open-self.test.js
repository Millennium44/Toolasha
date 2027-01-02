/** @vitest-environment happy-dom
 *
 * "Open with only you, not your party": the automatic load brings in this character alone, and the party comes
 * only when asked for. Worst failure: a party roster the player asked for (or edited) replaced by themselves
 * alone, or a party run shown as solo. Setting off is exactly what the editor did before.
 * The harness is the one `sim-editor.test.js` uses, cut down to a party of three.
 */

import { describe, test, it, expect, beforeEach, vi } from 'vitest';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';

const game = vi.hoisted(() => ({
    charId: 'me',
    members: [],
    missing: [],
    builds: [],
    nextRoster: null,
    loadouts: [],
    late: null,
    saved: {},
    hold: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return { character: { id: game.charId, name: 'Milkman' } };
        },
        getCurrentCharacterId: () => game.charId,
        getCurrentActions: () => [],
        getInitClientData: () => ({ itemDetailMap: {}, abilityDetailMap: {} }),
        getItemDetails: () => null,
        getHouseRooms: () => null,
        getLearnedAbilities: () => [],
        getSkills: () => null,
        getEquipment: () => new Map(),
        getPartyMembers: () => ({ members: game.members.map((m) => ({ ...m })), source: 'battle', updatedAt: 1 }),
    },
}));

vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildGameDataPayload: () => ({ itemDetailMap: {}, abilityDetailMap: {}, houseRoomDetailMap: {} }),
    buildAllPlayerDTOs: async (options = {}) => {
        game.builds.push(Boolean(options.selfOnly));
        return roster(options.selfOnly);
    },
    buildPlayerDTO: () => dto('player1'),
    parseShykaiImport: () => null,
    buildShykaiExportPlayer: () => ({}),
    applyLoadoutSnapshotToDTO: (build) => {
        if (!game.loadouts.length) return false;
        build.equipment = { '/equipment_types/main_hand': { hrid: '/items/sword' } };
        return true;
    },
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
    readScoped: async (base, store, fallback = null) => {
        await game.hold;
        return game.saved[base] ?? fallback;
    },
    writeScoped: async () => true,
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({
        getAllSnapshots: () => game.loadouts,
        getSnapshotById: () => null,
        resolveEquipment: () => [],
        ...game.late,
    }),
}));
vi.mock('../../utils/view-loadout.js', () => ({
    VIEW_LOADOUT_CONTEXT: { Party: 'party', GuildTrial: 'guild_trial' },
    isViewLoadoutAvailable: () => true,
    onPartyLoadoutsRestored: () => () => {},
    getLoadout: () => null,
    fetchLoadout: async () => null,
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));

const { SimEditor } = await import('./sim-editor.js');
const { default: config } = await import('../../core/config.js');

function dto(hrid) {
    return {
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
    };
}

/** What the adapter answers: this character alone, or the party as `game.members` has it */
function roster(selfOnly) {
    const names = selfOnly || game.members.length < 2 ? ['Milkman'] : game.members.map((m) => m.characterName);
    const missing = selfOnly ? [] : game.missing;
    const shown = names.filter((name) => !missing.includes(name));
    return {
        players: shown.map((_, i) => dto(`player${i + 1}`)),
        playerInfo: shown.map((name, i) => ({ hrid: `player${i + 1}`, name })),
        selfHrid: 'player1',
        missingMembers: missing,
        missingMemberIds: missing.map((name) => game.members.find((m) => m.characterName === name).characterID),
        profileStatus: shown.slice(1).map((name, i) => ({
            hrid: `player${i + 2}`,
            name,
            found: true,
            capturedAt: Date.now(),
            gearSource: 'profile',
        })),
    };
}

const PARTY = [
    { characterID: 'me', characterName: 'Milkman' },
    { characterID: 'two', characterName: 'Partner' },
    { characterID: 'three', characterName: 'Third' },
];

const names = (editor) => editor.getPlayerInfo().map((p) => p.name);
const partyButton = (el) => el.querySelector('[data-reset-players="party"]');
const selfButton = (el) => el.querySelector('[data-reset-players="self"]');
const quiet = (el) => {
    expect(el.textContent).not.toContain('Your party has changed');
    expect(el.textContent).not.toContain('Party as of');
    expect(el.textContent).not.toContain('Party profiles');
    expect(el.querySelector('[data-fetch-loadout]')).toBeNull();
};

async function open({ setting = true, ...options } = {}) {
    const el = document.createElement('div');
    const flag = { on: setting };
    const editor = new SimEditor({ editorEl: el, openWithSelf: () => flag.on, ...options });
    await editor.initEditor();
    return { el, editor, flag };
}

beforeEach(() => {
    resetSpriteSheetCache();
    game.charId = 'me';
    game.members = PARTY;
    game.missing = [];
    game.builds = [];
    game.loadouts = [];
    game.late = null;
    game.saved = {};
    game.hold = null;
});

describe('open with only you', () => {
    test('a party of three loads only this character, with no party hints and Reset to Party enabled', async () => {
        const { el, editor } = await open();

        expect(names(editor)).toEqual(['Milkman']);
        expect(editor.getSelfHrid()).toBe('player1');
        expect(editor.getMissingMembers()).toEqual([]);
        expect(editor.ignoresParty()).toBe(true);
        expect(partyButton(el).disabled).toBe(false);
        quiet(el);
    });

    test('the party changing while it is on says nothing and reloads nothing', async () => {
        const { el, editor } = await open();

        game.members = PARTY.slice(0, 2);
        editor.refreshFromGame();
        editor.renderEditor();

        expect(names(editor)).toEqual(['Milkman']);
        expect(game.builds).toEqual([true]);
        quiet(el);
    });

    test('Reset to Party, by its button, loads the party and brings the hints back', async () => {
        const { el, editor } = await open();

        partyButton(el).click();
        await vi.waitFor(() => expect(names(editor)).toEqual(['Milkman', 'Partner', 'Third']));

        expect(editor.ignoresParty()).toBe(false);
        expect(el.textContent).toContain('Party as of your last fight');
        expect(el.textContent).toContain('Party profiles');
        expect(el.querySelector('[data-fetch-loadout]')).not.toBeNull();

        game.members = PARTY.slice(0, 2);
        editor.refreshFromGame();
        expect(el.textContent).toContain('Your party has changed');
        // Reopening keeps what is loaded
        expect(names(editor)).toEqual(['Milkman', 'Partner', 'Third']);
    });

    test('Reset to Me afterwards goes quiet again', async () => {
        const { el, editor } = await open();
        partyButton(el).click();
        await vi.waitFor(() => expect(names(editor)).toHaveLength(3));

        selfButton(el).click();
        game.members = PARTY.slice(0, 2);
        editor.refreshFromGame();
        editor.renderEditor();

        expect(names(editor)).toEqual(['Milkman']);
        quiet(el);
    });

    test('the rebuild a profile arriving sets off after Reset to Party keeps the party', async () => {
        game.missing = ['Third'];
        const { editor } = await open();
        await editor.resetToParty({ fromButton: true });
        expect(names(editor)).toEqual(['Milkman', 'Partner']);

        game.missing = [];
        await editor._onProfileShared({ profile: { sharableCharacter: { id: 'three' } } });

        expect(names(editor)).toEqual(['Milkman', 'Partner', 'Third']);
        expect(game.builds).toEqual([true, false, false]);
    });

    test("the default loadout setting's gear does not stop that rebuild, and stays on", async () => {
        game.loadouts = [{ name: 'Tank', actionTypeHrid: '/action_types/combat' }];
        const spy = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'combatSim_defaultLoadout' ? 'Tank' : fallback));
        game.missing = ['Third'];
        const { editor } = await open({ setting: false });
        expect(editor.getSelectedLoadoutName()).toBe('Tank');

        game.missing = [];
        await editor._onProfileShared({ profile: { sharableCharacter: { id: 'three' } } });
        spy.mockRestore();

        expect(names(editor)).toEqual(['Milkman', 'Partner', 'Third']);
        expect(editor.getSelectedLoadoutName()).toBe('Tank');
        expect(editor.getEditedDTOs().player1.equipment).toHaveProperty('/equipment_types/main_hand');
    });

    it.each([
        { restore: "the setting's loadout, loaded late", saved: {} },
        { restore: 'the remembered pick', saved: { simEditorLoadoutName: 'Tank' } },
    ])("$restore goes on this character while a party member's tab is open", async ({ saved }) => {
        const tank = { name: 'Tank', actionTypeHrid: '/action_types/combat' };
        const spy = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'combatSim_defaultLoadout' ? 'Tank' : fallback));
        let loaded;
        const wait = new Promise((resolve) => (loaded = resolve));
        game.late = { snapshotsReady: false, whenReady: () => wait };
        const { el, editor } = await open({ setting: false });
        const late = !saved.simEditorLoadoutName;
        let restoring;
        if (!late) {
            game.saved = saved;
            game.loadouts = [tank];
            game.hold = wait;
            restoring = editor._restoreLoadoutMemory();
        }

        el.querySelector('[data-edit-tab="player2"]').click();
        game.loadouts = [tank];
        loaded(true);
        await restoring;
        await new Promise((resolve) => setTimeout(resolve, 0));
        spy.mockRestore();

        expect(editor.getEditedDTOs().player1.equipment).toHaveProperty('/equipment_types/main_hand');
        expect(editor.getEditedDTOs().player2.equipment).toEqual({});
        expect(editor.getActiveEditPlayer()).toBe('player2');
    });

    test('a new editor (page reload, character switch) starts with only you again', async () => {
        const first = await open();
        await first.editor.resetToParty({ fromButton: true });

        const { editor } = await open();

        expect(names(editor)).toEqual(['Milkman']);
    });

    test('turning it on or off leaves the loaded players and their hints alone', async () => {
        const party = await open({ setting: false });
        party.flag.on = true;
        party.editor.refreshFromGame();
        party.editor.renderEditor();
        expect(names(party.editor)).toHaveLength(3);
        expect(party.el.textContent).toContain('Party as of');

        const solo = await open();
        solo.flag.on = false;
        solo.editor.renderEditor();
        expect(names(solo.editor)).toEqual(['Milkman']);
        quiet(solo.el);
    });

    test('off is today: the party loads with its hints', async () => {
        const { el, editor } = await open({ setting: false });

        expect(names(editor)).toEqual(['Milkman', 'Partner', 'Third']);
        expect(game.builds).toEqual([false]);
        expect(el.textContent).toContain('Party as of your last fight');
        expect(el.querySelector('[data-fetch-loadout]')).not.toBeNull();
    });

    test('with no party it is this character either way', async () => {
        game.members = [];
        const { el, editor } = await open();

        expect(names(editor)).toEqual(['Milkman']);
        expect(partyButton(el).disabled).toBe(true);
    });

    test('the lab editor, which passes no setting, is unaffected', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, labMode: true });

        expect(editor.ignoresParty()).toBe(false);
    });

    test.each([{ labMode: true }, { labMode: true, skillingMode: true }])(
        'the lab editors open with only this character, and no food or drinks: %o',
        async (options) => {
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el, ...options });
            await editor.initEditor();

            expect(names(editor)).toEqual(['Milkman']);
            expect(el.querySelector('[data-arrow="consumable-section"]')).toBeNull();
        }
    );
});
