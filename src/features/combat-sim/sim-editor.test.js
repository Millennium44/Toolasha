/** @vitest-environment happy-dom
 *
 * Getting back to yourself in the Sim Editor.
 *
 * The Configure tab is easy to fill with strangers: every "+ Import" adds a
 * player and nothing removes them but clicking each × in turn. The two reset
 * buttons are the way back, and what is worth asserting about them is that they
 * read *live* data rather than restoring `_originalDTOs` — that snapshot is
 * whatever was loaded last, which after an import is the strangers themselves.
 *
 * The community-buff ceiling lives here too, because the editor's input is one
 * of the two places that has to agree with the game's Lv20 cap; the other is
 * `MAX_COMMUNITY_BUFF_LEVEL` in upgrade-advisor.js.
 */

import { describe, test, it, expect, beforeEach, afterEach, vi } from 'vitest';
import config from '../../core/config.js';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';
import { partyLevelGaps } from '../../utils/dungeon-level-gap.js';
import { combatLevel } from '../../utils/combat-level.js';

const game = vi.hoisted(() => ({
    charId: 'me',
    buildHold: null,
    characterData: { character: { id: 'me', name: 'Milkman' } },
    selfDTO: null,
    allPlayers: null,
    /** What the game says the house is now: Map of room hrid → {level} */
    houseRooms: null,
    /** The roster the last `new_battle` named, or null before any fight */
    battleParty: null,
    /** Set per-test to stub what a player DTO exports to */
    buildExport: null,
    /** Set per-test to stub what a pasted "+ Import" text parses to */
    parseImport: null,
    /** The learned abilities the game holds now: [{abilityHrid, level}] */
    learnedAbilities: null,
    /** The skills the game holds now: [{skillHrid, level}] */
    skills: null,
    /** The gear worn now: entries of item location hrid -> {itemHrid, enhancementLevel} */
    equipment: null,
    /** The item sheet, for resolving a worn item's equipment type */
    itemDetailMap: null,
    /** Where the party record came from ('party' after a party_updated, 'login' before) */
    partyInfoSource: 'party',
    /** When the login party record arrived, or null */
    partyInfoReceivedAt: null,
    /** The roster a fight named, as data-manager keeps it, or null */
    battleRoster: null,
    /** What buildGameDataPayload answers, or null for the empty default */
    gameData: null,
    /** The character action queue */
    actions: null,
    /** Set to make the live reads throw */
    readsThrow: false,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        getCurrentCharacterId: () => game.charId,
        getCurrentActions: () => game.actions || [],
        get partyInfoSource() {
            return game.partyInfoSource;
        },
        get partyInfoReceivedAt() {
            return game.partyInfoReceivedAt;
        },
        get battlePartyRoster() {
            return game.battleRoster;
        },
        getInitClientData: () => ({ itemDetailMap: game.itemDetailMap || {}, abilityDetailMap: {} }),
        getItemDetails: () => null,
        getHouseRooms: () => game.houseRooms,
        getLearnedAbilities: () => {
            if (game.readsThrow) throw new Error('not loaded');
            return game.learnedAbilities ? game.learnedAbilities.map((entry) => ({ ...entry })) : [];
        },
        getSkills: () => {
            if (game.readsThrow) throw new Error('not loaded');
            return game.skills ? [...game.skills] : null;
        },
        getEquipment: () => {
            if (game.readsThrow) throw new Error('not loaded');
            return new Map(game.equipment || []);
        },
        // The same precedence the real one applies: a roster read off a battle
        // beats the one `init_character_data` froze at page load
        getPartyMembers: () => {
            if (game.battleParty) {
                return { members: game.battleParty.map((member) => ({ ...member })), source: 'battle', updatedAt: 1 };
            }
            const slots = game.characterData?.partyInfo?.partySlotMap;
            const members = slots
                ? Object.values(slots)
                      .filter((member) => member?.characterID)
                      .map((member) => ({ characterID: member.characterID, characterName: member.characterName || '' }))
                : [];
            return { members, source: members.length ? 'login' : 'none', updatedAt: null };
        },
    },
}));

// The guild side of the game: what the shrines' buff details are, what this
// character has bought, what the guild has built, and how fresh that reading is
const guild = vi.hoisted(() => ({
    detailMap: {},
    levels: {},
    caps: {},
    snapshot: { capturedAt: null, hydrated: false },
}));

vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildGameDataPayload: () => game.gameData || { itemDetailMap: {}, abilityDetailMap: {}, houseRoomDetailMap: {} },
    buildAllPlayerDTOs: async () => {
        // A build left open, so a test can land a character switch inside one
        if (game.buildHold) await game.buildHold;
        return game.allPlayers;
    },
    buildPlayerDTO: () => (game.selfDTO ? structuredClone(game.selfDTO) : null),
    parseShykaiImport: (text) => (game.parseImport ? game.parseImport(text) : null),
    buildShykaiExportPlayer: (dto, name) => (game.buildExport ? game.buildExport(dto, name) : { name, dto }),
    // The real one returns false for a name no snapshot answers to, which is
    // what the remembered-selection restore leans on
    applyLoadoutSnapshotToDTO: (dto, name, _gameData, options) => {
        bridge.applied.push(name);
        (bridge.options ??= []).push(options);
        // The real one takes a snapshot object as given, without a name lookup
        const found = name && typeof name === 'object' ? true : bridge.snapshots.some((snap) => snap.name === name);
        // The real function mutates the DTO to match the snapshot; a test that
        // cares whether a legitimate loadout/current-gear difference gets
        // mistaken for a hand edit needs that mutation to actually happen.
        if (found && bridge.mutate) bridge.mutate(dto);
        return found;
    },
    getGuildBuffDetailMap: () => guild.detailMap,
    guildBuffMaxLevel: () => 20,
    applyGuildBuffLevel: (buffs, detail, level) => [
        ...(Array.isArray(buffs) ? buffs : []).filter((buff) => buff?.from !== detail?.hrid),
        { from: detail?.hrid, level },
    ],
    readGuildShrineLevels: () => ({ ...guild.levels }),
    readGuildShrineCaps: () => ({ ...guild.caps }),
    readGuildShrineSnapshot: () => ({ levels: { ...guild.levels }, ...guild.snapshot }),
    // The real one, not a stand-in: the level-gap tests below care about the
    // actual arithmetic, not just that some function got called.
    recomputeLevelGapDebuffs: (players) => {
        const list = Array.isArray(players) ? players.filter(Boolean) : [];
        if (!list.length) return;
        const levelOf = (p) =>
            combatLevel({
                stamina: p.staminaLevel,
                intelligence: p.intelligenceLevel,
                attack: p.attackLevel,
                defense: p.defenseLevel,
                melee: p.meleeLevel,
                ranged: p.rangedLevel,
                magic: p.magicLevel,
            }).exact;
        const gaps = partyLevelGaps(list.map(levelOf));
        list.forEach((player, index) => (player.debuffOnLevelGap = gaps[index] ?? 0));
    },
}));

// This bundle's own (direct-import) copy of the store. In the packaged build it
// is never fed by the websocket, so it answers empty — the bug this guards.
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], resolveEquipment: () => [] },
}));

// Per-character settings, in memory: the loadout the editor last simmed with
// lives here, and nothing in this suite is about IndexedDB.
const settings = vi.hoisted(() => ({ values: new Map(), hold: null, writes: [], writeHold: null }));
vi.mock('../../utils/character-key.js', () => ({
    readScoped: async (base, storeName, defaultValue = null) => {
        // A read left open, so a test can land a character switch inside one
        if (settings.hold) await settings.hold;
        return settings.values.has(base) ? settings.values.get(base) : defaultValue;
    },
    writeScoped: async (base, value) => {
        // Which character's key this write resolves to is fixed as the call starts
        settings.writes.push({ base, owner: game.charId });
        if (settings.writeHold && base === 'simEditorLoadoutName') await settings.writeHold;
        settings.values.set(base, value);
    },
}));

// The fed store lives behind the bundle bridge; the picker must read it there.
const bridge = vi.hoisted(() => ({ snapshots: [], applied: [], mutate: null }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({
        getAllSnapshots: () => bridge.snapshots,
        getSnapshotById: (id) => bridge.snapshots.find((snap) => snap.id === id) ?? null,
        resolveEquipment: () => [],
        ...bridge.late,
    }),
}));

// The game's View Loadout: whether this build has it, and what a fetch answers
const viewLoadout = vi.hoisted(() => ({
    available: false,
    fetches: [],
    result: null,
    captured: {},
    // A reply that must not settle until the test releases it, so a scenario
    // change can be made to land while the fetch is still out
    hang: false,
    pendingResolve: null,
    // Subscribers to onPartyLoadoutsRestored, so a test can announce a restore
    restoreListeners: new Set(),
}));
vi.mock('../../utils/view-loadout.js', () => ({
    VIEW_LOADOUT_CONTEXT: { Party: 'party', GuildTrial: 'guild_trial' },
    isViewLoadoutAvailable: () => viewLoadout.available,
    onPartyLoadoutsRestored: (listener) => {
        viewLoadout.restoreListeners.add(listener);
        return () => viewLoadout.restoreListeners.delete(listener);
    },
    getLoadout: (id, context) => (context === 'party' ? (viewLoadout.captured[id] ?? null) : null),
    fetchLoadout: async (member, context, kind) => {
        viewLoadout.fetches.push({ member, context, kind });
        if (viewLoadout.hang) {
            return new Promise((resolve) => {
                viewLoadout.pendingResolve = () => resolve(viewLoadout.result);
            });
        }
        return viewLoadout.result;
    },
}));

// The game's websocket hook: handlers by type, and the chain the profile write runs behind
const ws = vi.hoisted(() => ({ handlers: new Map(), chain: null }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            if (!ws.handlers.has(type)) ws.handlers.set(type, []);
            ws.handlers.get(type).push(handler);
        },
        off: (type, handler) => {
            const list = ws.handlers.get(type) || [];
            const at = list.indexOf(handler);
            if (at > -1) list.splice(at, 1);
        },
        get _profileChain() {
            return ws.chain;
        },
    },
}));

const { SimEditor } = await import('./sim-editor.js');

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

const PARTY_BTN = '[data-reset-players="party"]';

/** An editor with two imported strangers loaded and nothing of the player's own */
function editorWithStrangers() {
    const el = document.createElement('div');
    const editor = new SimEditor({ editorEl: el });
    editor.importPlayers([emptyDTO('x'), emptyDTO('y')], ['Stranger A', 'Stranger B']);
    return { el, editor };
}

beforeEach(() => {
    ws.handlers.clear();
    ws.chain = null;
    viewLoadout.available = false;
    viewLoadout.fetches = [];
    viewLoadout.result = null;
    viewLoadout.captured = {};
    viewLoadout.hang = false;
    viewLoadout.pendingResolve = null;
    viewLoadout.restoreListeners.clear();
    bridge.snapshots = [];
    bridge.applied = [];
    bridge.mutate = null;
    settings.values.clear();
    settings.hold = null;
    guild.detailMap = {};
    guild.levels = {};
    guild.caps = {};
    guild.snapshot = { capturedAt: null, hydrated: false };
    game.charId = 'me';
    game.buildHold = null;
    game.characterData = { character: { id: 'me', name: 'Milkman' } };
    game.battleParty = null;
    game.actions = null;
    game.gameData = null;
    game.partyInfoSource = 'party';
    game.partyInfoReceivedAt = null;
    game.battleRoster = null;
    game.selfDTO = { ...emptyDTO('player1'), attackLevel: 90, debuffOnLevelGap: 0.3 };
    game.houseRooms = null;
    game.buildExport = null;
    game.parseImport = null;
    game.learnedAbilities = null;
    game.skills = null;
    game.equipment = null;
    game.itemDetailMap = null;
    game.readsThrow = false;
    game.allPlayers = {
        players: [
            { ...emptyDTO('player1'), attackLevel: 90 },
            { ...emptyDTO('player2'), attackLevel: 70 },
        ],
        playerInfo: [
            { hrid: 'player1', name: 'Milkman' },
            { hrid: 'player2', name: 'Partner' },
        ],
        selfHrid: 'player1',
        missingMembers: [],
    };
});

describe('house rooms follow the game', () => {
    test('a room built after the panel opened is read at the next run', () => {
        const { editor } = editorWithStrangers();
        game.selfDTO.houseRooms = { '/house_rooms/dojo': 2, '/house_rooms/garden': 8 };
        editor.resetToSelf();
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(2);

        // The House tab builds Dojo 3 while the panel is open
        game.houseRooms = new Map([
            ['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 3 }],
            ['/house_rooms/garden', { houseRoomHrid: '/house_rooms/garden', level: 8 }],
        ]);
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(3);
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/garden']).toBe(8);
    });

    test('a room the user edited by hand is theirs, whatever the game says', () => {
        const { editor } = editorWithStrangers();
        game.selfDTO.houseRooms = { '/house_rooms/dojo': 2 };
        editor.resetToSelf();
        // Hand-edited in the editor to a hypothetical 5
        editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo'] = 5;

        game.houseRooms = new Map([['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 3 }]]);
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(5);
    });

    test("a character simmed from their profile keeps their house, not this player's", () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        const stranger = emptyDTO('player1');
        stranger.houseRooms = { '/house_rooms/dojo': 5, '/house_rooms/garden': 3 };
        editor.openWithExternalDTO(stranger, 'Venaam');

        // This player's own house says otherwise
        game.houseRooms = new Map([
            ['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 2 }],
            ['/house_rooms/garden', { houseRoomHrid: '/house_rooms/garden', level: 8 }],
        ]);

        const rooms = editor.getEditedDTOs().player1.houseRooms;
        expect(rooms['/house_rooms/dojo']).toBe(5);
        expect(rooms['/house_rooms/garden']).toBe(3);
    });
});

describe('reset to me', () => {
    test('replaces every imported player with the live character', () => {
        const { editor } = editorWithStrangers();
        expect(editor.getPlayerInfo()).toHaveLength(2);

        expect(editor.resetToSelf()).toBe(true);

        expect(editor.getPlayerInfo()).toEqual([{ hrid: 'player1', name: 'Milkman' }]);
        expect(Object.keys(editor.getEditedDTOs())).toEqual(['player1']);
        expect(editor.getSelfHrid()).toBe('player1');
    });

    test('reads the character now, not the snapshot the import left behind', () => {
        const { editor } = editorWithStrangers();
        // A level-up between opening the panel and pressing the button
        game.selfDTO.attackLevel = 99;

        editor.resetToSelf();

        expect(editor.getEditedDTOs().player1.attackLevel).toBe(99);
    });

    test('a solo character carries no level-gap debuff', () => {
        const { editor } = editorWithStrangers();

        editor.resetToSelf();

        expect(editor.getEditedDTOs().player1.debuffOnLevelGap).toBe(0);
    });

    test('the loadout dropdown goes back to current gear', () => {
        const { editor } = editorWithStrangers();
        editor._selectedLoadoutName = 'Bruteforce';

        editor.resetToSelf();

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('says so rather than blanking when there is no character to read', () => {
        const { el, editor } = editorWithStrangers();
        game.selfDTO = null;

        expect(editor.resetToSelf()).toBe(false);

        el.querySelector('[data-reset-players="self"]').click();
        expect(el.textContent).toContain('No character data available');
    });
});

describe('reset to party', () => {
    test('loads this character and the party members alongside them', async () => {
        const { editor } = editorWithStrangers();

        await editor.resetToParty();

        expect(editor.getPlayerInfo().map((p) => p.name)).toEqual(['Milkman', 'Partner']);
        expect(editor.getSelfHrid()).toBe('player1');
        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('a member whose profile was never shared is named, not invented', async () => {
        const { el, editor } = editorWithStrangers();
        game.allPlayers.missingMembers = ['Ghost'];

        await editor.resetToParty();

        expect(el.textContent).toContain('Ghost');
        expect(el.textContent).toContain('needs their profile');
        expect(el.textContent).toContain('click them → Profile');
        expect(editor.getMissingMembers()).toEqual(['Ghost']);
    });
});

describe('the Solo note', () => {
    const note = (el) => el.querySelector('[data-solo-note]');

    test('saved on and a party loaded: names the selected player, whom Solo runs, and the count', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, soloMode: true });
        editor.importPlayers([emptyDTO('x'), emptyDTO('y'), emptyDTO('z')], ['Ann', 'Ben', 'Cy']);
        const selected = editor.getPlayerInfo().find((p) => p.hrid === editor.getActiveEditPlayer());

        expect(note(el).textContent).toContain(`only ${selected.name} is simulated, not the 3 loaded players`);
    });

    test('ticking and unticking the real checkbox shows and drops it', () => {
        const { el } = editorWithStrangers();
        expect(note(el)).toBeNull();

        const toggle = el.querySelector('#mwi-csim-solo-toggle');
        toggle.checked = true;
        toggle.dispatchEvent(new Event('change'));
        expect(note(el).textContent).toContain('not the 2 loaded players');

        const toggleAgain = el.querySelector('#mwi-csim-solo-toggle');
        toggleAgain.checked = false;
        toggleAgain.dispatchEvent(new Event('change'));
        expect(note(el)).toBeNull();
    });

    test('one player loaded: Solo has nothing to narrow, so no note', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, soloMode: true });
        editor.importPlayers([emptyDTO('x')], ['Ann']);

        expect(note(el)).toBeNull();
    });
});

describe('a missing member whose profile opens', () => {
    const SELF = { characterID: 'me', characterName: 'Milkman' };
    const GHOST = { characterID: 'g1', characterName: 'Ghost' };
    const shared = (id, name = 'Ghost') => ({ type: 'profile_shared', profile: { sharableCharacter: { id, name } } });
    const fire = (message) => Promise.all((ws.handlers.get('profile_shared') || []).map((h) => h(message)));

    /** A party of me and Ghost; Ghost has no cached profile until `profileArrives()` */
    async function missingGhostEditor() {
        game.battleParty = [SELF, GHOST];
        game.allPlayers = {
            players: [{ ...emptyDTO('player1'), attackLevel: 90 }],
            playerInfo: [{ hrid: 'player1', name: 'Milkman' }],
            selfHrid: 'player1',
            missingMembers: ['Ghost'],
            missingMemberIds: ['g1'],
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        return { el, editor };
    }
    function profileArrives() {
        game.allPlayers = {
            players: [
                { ...emptyDTO('player1'), attackLevel: 90 },
                { ...emptyDTO('player2'), attackLevel: 70 },
            ],
            playerInfo: [
                { hrid: 'player1', name: 'Milkman' },
                { hrid: 'player2', name: 'Ghost' },
            ],
            selfHrid: 'player1',
            missingMembers: [],
            missingMemberIds: [],
        };
    }

    test('an untouched editor is rebuilt with them in it', async () => {
        const { editor } = await missingGhostEditor();
        expect(editor.getMissingMembers()).toEqual(['Ghost']);
        expect(ws.handlers.get('profile_shared')).toHaveLength(1);

        profileArrives();
        await fire(shared('g1'));

        expect(editor.getPlayerInfo().map((p) => p.name)).toEqual(['Milkman', 'Ghost']);
        expect(editor.getMissingMembers()).toEqual([]);
        // Nobody is missing any more, so the listener goes
        expect(ws.handlers.get('profile_shared')).toHaveLength(0);
    });

    test('waits for the profile write before reading the list', async () => {
        const { editor } = await missingGhostEditor();
        let land;
        ws.chain = new Promise((resolve) => (land = resolve));
        const pending = fire(shared('g1'));
        await Promise.resolve();
        expect(editor.getMissingMembers()).toEqual(['Ghost']);

        profileArrives();
        land();
        await pending;
        expect(editor.getPlayerInfo()).toHaveLength(2);
    });

    test('an edited editor is left alone and says so', async () => {
        const { el, editor } = await missingGhostEditor();
        editor.getEditedDTOs().player1.attackLevel = 120;
        profileArrives();

        await fire(shared('g1'));

        expect(editor.getPlayerInfo()).toHaveLength(1);
        expect(editor.getEditedDTOs().player1.attackLevel).toBe(120);
        expect(el.textContent).toContain("Ghost's profile arrived — Reset to Party to add them.");
    });

    test('a second profile arriving while the first rebuild is in flight still adds its member', async () => {
        const WISP = { characterID: 'w1', characterName: 'Wisp' };
        game.battleParty = [SELF, GHOST, WISP];
        game.allPlayers = {
            players: [{ ...emptyDTO('player1'), attackLevel: 90 }],
            playerInfo: [{ hrid: 'player1', name: 'Milkman' }],
            selfHrid: 'player1',
            missingMembers: ['Ghost', 'Wisp'],
            missingMemberIds: ['g1', 'w1'],
        };
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        await editor.initEditor({ restoreLoadout: false });

        let landGhost, landWisp;
        ws.chain = new Promise((resolve) => (landGhost = resolve));
        const ghostDone = fire(shared('g1'));
        ws.chain = new Promise((resolve) => (landWisp = resolve));
        const wispDone = fire(shared('w1', 'Wisp'));

        // Ghost's write lands first; the list it reads has Ghost but not yet Wisp
        game.allPlayers = {
            players: [
                { ...emptyDTO('player1'), attackLevel: 90 },
                { ...emptyDTO('player2'), attackLevel: 70 },
            ],
            playerInfo: [
                { hrid: 'player1', name: 'Milkman' },
                { hrid: 'player2', name: 'Ghost' },
            ],
            selfHrid: 'player1',
            missingMembers: ['Wisp'],
            missingMemberIds: ['w1'],
        };
        landGhost();
        await ghostDone;
        expect(editor.getMissingMembers()).toEqual(['Wisp']);

        // Then Wisp's lands, after Ghost's rebuild already moved the scenario on
        game.allPlayers = {
            players: [
                { ...emptyDTO('player1'), attackLevel: 90 },
                { ...emptyDTO('player2'), attackLevel: 70 },
                { ...emptyDTO('player3'), attackLevel: 60 },
            ],
            playerInfo: [
                { hrid: 'player1', name: 'Milkman' },
                { hrid: 'player2', name: 'Ghost' },
                { hrid: 'player3', name: 'Wisp' },
            ],
            selfHrid: 'player1',
            missingMembers: [],
            missingMemberIds: [],
        };
        landWisp();
        await wispDone;

        expect(editor.getPlayerInfo().map((p) => p.name)).toEqual(['Milkman', 'Ghost', 'Wisp']);
        expect(editor.getMissingMembers()).toEqual([]);
    });

    test('a build imported over a player counts as an edit, though it moves the baseline too', async () => {
        const { el, editor } = await missingGhostEditor();
        expect(editor.replacePlayer('player1', { ...emptyDTO('x'), attackLevel: 133 }, 'Milkman')).toBe(true);
        profileArrives();

        await fire(shared('g1'));

        expect(editor.getPlayerInfo()).toHaveLength(1);
        expect(editor.getEditedDTOs().player1.attackLevel).toBe(133);
        expect(el.textContent).toContain("Ghost's profile arrived — Reset to Party to add them.");
    });

    test('a removed player counts as an edit, though the baseline loses them too', async () => {
        const BOB = { characterID: 'b1', characterName: 'Bob' };
        game.battleParty = [SELF, BOB, GHOST];
        game.allPlayers = {
            players: [
                { ...emptyDTO('player1'), attackLevel: 90 },
                { ...emptyDTO('player2'), attackLevel: 80 },
            ],
            playerInfo: [
                { hrid: 'player1', name: 'Milkman' },
                { hrid: 'player2', name: 'Bob' },
            ],
            selfHrid: 'player1',
            missingMembers: ['Ghost'],
            missingMemberIds: ['g1'],
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        el.querySelector('[data-remove-player="player2"]').click();
        expect(editor.getPlayerInfo().map((p) => p.name)).toEqual(['Milkman']);

        game.allPlayers = {
            players: [
                { ...emptyDTO('player1'), attackLevel: 90 },
                { ...emptyDTO('player2'), attackLevel: 80 },
                { ...emptyDTO('player3'), attackLevel: 70 },
            ],
            playerInfo: [
                { hrid: 'player1', name: 'Milkman' },
                { hrid: 'player2', name: 'Bob' },
                { hrid: 'player3', name: 'Ghost' },
            ],
            selfHrid: 'player1',
            missingMembers: [],
            missingMemberIds: [],
        };
        await fire(shared('g1'));

        expect(editor.getPlayerInfo().map((p) => p.name)).toEqual(['Milkman']);
    });

    test('a picked loadout counts as an edit', async () => {
        const { editor } = await missingGhostEditor();
        editor._selectedLoadoutName = 'Bruteforce';
        profileArrives();

        await fire(shared('g1'));

        expect(editor.getPlayerInfo()).toHaveLength(1);
    });

    test('an edit made while the rebuild was reading is not thrown away', async () => {
        const { editor } = await missingGhostEditor();
        profileArrives();
        let release;
        game.buildHold = new Promise((resolve) => (release = resolve));
        const pending = fire(shared('g1'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        editor.getEditedDTOs().player1.attackLevel = 120;
        release();
        await pending;

        expect(editor.getPlayerInfo()).toHaveLength(1);
        expect(editor.getEditedDTOs().player1.attackLevel).toBe(120);
    });

    test('a profile for someone who is not missing does nothing', async () => {
        const { el, editor } = await missingGhostEditor();
        profileArrives();

        await fire(shared('someone-else', 'Other'));

        expect(editor.getPlayerInfo()).toHaveLength(1);
        expect(el.textContent).not.toContain('profile arrived');
    });

    test('a character switch while waiting applies nothing', async () => {
        const { editor } = await missingGhostEditor();
        profileArrives();
        let land;
        ws.chain = new Promise((resolve) => (land = resolve));
        const pending = fire(shared('g1'));
        await Promise.resolve();
        game.charId = 'someone-new';
        land();
        await pending;

        expect(editor.getPlayerInfo()).toHaveLength(1);
        expect(editor.getMissingMembers()).toEqual(['Ghost']);
    });

    test('the listener is removed when the editor resets', async () => {
        const { editor } = await missingGhostEditor();
        expect(ws.handlers.get('profile_shared')).toHaveLength(1);

        editor.reset();

        expect(ws.handlers.get('profile_shared')).toHaveLength(0);
    });

    test('a fetch that leaves the member missing says their Profile is still needed', async () => {
        viewLoadout.available = true;
        viewLoadout.result = { status: 'done', entry: { hasLoadout: true } };
        const { el, editor } = await missingGhostEditor();

        await editor.fetchPartyMemberLoadout(GHOST);

        expect(el.textContent).toContain("Fetched Ghost's party loadout, but the sim still needs their Profile");
        expect(el.textContent).toContain('click them → Profile');
    });
});

describe('equipment an import could not place', () => {
    /**
     * The parse fails closed on an item the game's own sheet cannot resolve rather
     * than guessing its slot from the export's raw location string. Left to a
     * console warning, a dropped main hand reads on screen as a character who
     * simply fights unarmed.
     */
    const SKIPPED = [
        {
            slot: 1,
            itemHrid: '/items/unknown_blade',
            itemName: 'Unknown Blade',
            itemLocationHrid: '/item_locations/two_hand',
        },
    ];

    test('is named in the editor, not only in the console', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });

        editor.importPlayers([emptyDTO('x')], ['Stranger A'], SKIPPED);

        expect(el.textContent).toContain('Unknown Blade');
        expect(el.textContent).toContain('Not equipped from the import');
    });

    test('what an import clamped or cut is said in the editor, and goes with a reset', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('x')], ['Stranger A'], [], [{ slot: 1, text: 'Stranger A: 2 food cut' }]);

        expect(el.textContent).toContain('Adjusted on import');
        expect(el.textContent).toContain('2 food cut');

        editor.resetToSelf();
        expect(el.textContent).not.toContain('Adjusted on import');
    });

    test('says nothing when every piece resolved', () => {
        const { el } = editorWithStrangers();
        expect(el.textContent).not.toContain('Not equipped from the import');
    });

    /**
     * An import appends its players to whoever is already loaded, so the players
     * the first import brought in are still in the party after a second one. A
     * second import that placed everything must not therefore clear the note
     * about the first import's dropped gear — that is the hole back, silent
     * again, with the affected character still being simmed.
     */
    test("a second import does not clear the first import's note", () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('x')], ['Stranger A'], SKIPPED);

        editor.importPlayers([emptyDTO('y')], ['Stranger B'], []);

        expect(el.textContent).toContain('Unknown Blade');
    });

    test('the note does not survive a reset to the live character', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('x')], ['Stranger A'], SKIPPED);

        editor.resetToSelf();

        expect(el.textContent).not.toContain('Not equipped from the import');
    });
});

describe('the reset buttons', () => {
    test('both sit beside the player chips', () => {
        const { el } = editorWithStrangers();

        expect(el.querySelector('[data-reset-players="self"]')).toBeTruthy();
        expect(el.querySelector('[data-reset-players="party"]')).toBeTruthy();
    });

    test('Reset to Party is disabled, with a reason, when there is no party', () => {
        const { el } = editorWithStrangers();

        const party = el.querySelector('[data-reset-players="party"]');
        expect(party.disabled).toBe(true);
        expect(party.getAttribute('title')).toContain('not in a party');
    });

    test('a party of one is not a party — that is what Reset to Me already does', () => {
        game.characterData.partyInfo = { partySlotMap: { 1: { characterID: 'me' } } };
        const { el, editor } = editorWithStrangers();

        expect(editor.hasPartyData()).toBe(false);
        expect(el.querySelector('[data-reset-players="party"]').disabled).toBe(true);
    });

    test('two filled slots enable it', () => {
        game.characterData.partyInfo = { partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'them' } } };
        const { el, editor } = editorWithStrangers();

        expect(editor.hasPartyData()).toBe(true);
        expect(el.querySelector('[data-reset-players="party"]').disabled).toBe(false);
    });

    test('an emptied player list still offers the way back', () => {
        const { el, editor } = editorWithStrangers();
        el.querySelectorAll('[data-remove-player]').forEach((x) => x.click());

        expect(el.textContent).toContain('No players loaded');
        expect(el.querySelector('[data-reset-players="self"]')).toBeTruthy();

        el.querySelector('[data-reset-players="self"]').click();
        expect(editor.getPlayerInfo()).toEqual([{ hrid: 'player1', name: 'Milkman' }]);
    });
});

/**
 * The party the panel offers, and whether it is the party the player is in.
 *
 * The reported bug: a five-person party joined after the page loaded, and the
 * panel still listed the two characters from the previous session — because the
 * only party the client ever states is the one `init_character_data` carried.
 * The roster the last battle named moves, so the panel follows that instead, and
 * says which of the two it is reading.
 */
describe('a party joined after the page loaded', () => {
    test('enables Reset to Party without a reload', () => {
        // Logged in alone, so the frozen login map knows nothing about it
        const { el, editor } = editorWithStrangers();
        expect(editor.hasPartyData()).toBe(false);

        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'a', characterName: 'Ally' },
        ];
        editor.renderEditor();

        expect(editor.hasPartyData()).toBe(true);
        expect(el.querySelector(PARTY_BTN).disabled).toBe(false);
    });

    test('beats the stale login party rather than being merged with it', () => {
        game.characterData.partyInfo = {
            partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'old' } },
        };
        game.battleParty = [{ characterID: 'me', characterName: 'Milkman' }];
        const { editor } = editorWithStrangers();

        expect(editor.hasPartyData()).toBe(false);
    });

    test('a party left while idle still disables the button once a solo fight lands', () => {
        game.characterData.partyInfo = {
            partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'old' } },
        };
        const { el, editor } = editorWithStrangers();
        expect(el.querySelector(PARTY_BTN).disabled).toBe(false);

        game.battleParty = [{ characterID: 'me', characterName: 'Milkman' }];
        editor.renderEditor();

        expect(el.querySelector(PARTY_BTN).disabled).toBe(true);
        expect(el.querySelector(PARTY_BTN).getAttribute('title')).toContain('not in a party');
    });
});

describe('the panel says how fresh its party is', () => {
    test('a list loaded from the login party says so', async () => {
        game.characterData.partyInfo = {
            partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'old' } },
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.textContent).toContain('Party as of when the page loaded');
    });

    test('a list loaded from a battle roster says that instead', async () => {
        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'a', characterName: 'Ally' },
        ];
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.textContent).toContain('Party as of your last fight');
    });

    test('a party that moves under the loaded list is called out', async () => {
        game.characterData.partyInfo = {
            partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'old' } },
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();
        expect(el.textContent).not.toContain('has changed since this list was loaded');

        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'a', characterName: 'Ally' },
            { characterID: 'b', characterName: 'Buddy' },
        ];

        // What reopening the panel calls — the loaded players are the user's
        // scenario, so the change is reported rather than applied behind them
        expect(editor.refreshFromGame()).toBe(true);
        expect(el.textContent).toContain('has changed since this list was loaded');
        expect(editor.getPlayerInfo()).toHaveLength(2);
    });

    test('a solo character is told nothing, because there is nothing to be stale', () => {
        const { el } = editorWithStrangers();

        expect(el.textContent).not.toContain('Party as of');
        expect(el.textContent).not.toContain('has changed since this list was loaded');
    });

    test('an import is not a party, so it is never accused of drifting from one', () => {
        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'a', characterName: 'Ally' },
        ];
        const { el } = editorWithStrangers();

        expect(el.textContent).not.toContain('has changed since this list was loaded');
    });

    test('a member with no shared profile still gets the Not loaded note', async () => {
        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'a', characterName: 'Ally' },
        ];
        game.allPlayers = { ...game.allPlayers, missingMembers: ['Ally'] };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.textContent).toContain('Not loaded: Ally');
        expect(el.textContent).toContain('needs their profile');
    });
});

describe('party profile ages', () => {
    const DAY = 24 * 60 * 60 * 1000;

    test('each loaded member shows how old their cached profile is, and a gearless one is called out', async () => {
        const now = Date.now();
        game.allPlayers = {
            ...game.allPlayers,
            players: [...game.allPlayers.players, { ...emptyDTO('player3'), attackLevel: 60 }],
            playerInfo: [...game.allPlayers.playerInfo, { hrid: 'player3', name: 'Shy' }],
            profileStatus: [
                { hrid: 'player2', name: 'Partner', found: true, capturedAt: now - 3 * DAY, gearless: false },
                { hrid: 'player3', name: 'Shy', found: true, capturedAt: null, gearless: true, hidden: true },
            ],
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.textContent).toContain('Party profiles:');
        expect(el.textContent).toContain('Partner 3 d old');
        expect(el.textContent).toContain('Shy age unknown');
        expect(el.textContent).toContain('Shy: included with NO gear (their profile hides equipment)');
        expect(el.querySelector('[data-edit-tab="player2"]').getAttribute('title')).toBe('Profile 3 d old');
    });

    test('a member removed from the list takes their note with them', async () => {
        game.allPlayers = {
            ...game.allPlayers,
            profileStatus: [
                { hrid: 'player2', name: 'Partner', found: true, capturedAt: null, gearless: true, hidden: false },
            ],
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();
        expect(el.textContent).toContain('Partner: included with NO gear');

        editor._editedPlayerInfo = editor._editedPlayerInfo.filter((entry) => entry.hrid !== 'player2');
        delete editor._editedDTOs.player2;
        editor.renderEditor();

        expect(el.textContent).not.toContain('Party profiles:');
        expect(editor.getProfileStatus()).toEqual([]);
    });

    test('resetting to self forgets the party notes', async () => {
        game.allPlayers = {
            ...game.allPlayers,
            profileStatus: [{ hrid: 'player2', name: 'Partner', found: true, capturedAt: Date.now(), gearless: false }],
        };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();
        expect(el.textContent).toContain('Partner 1 min old');

        editor.resetToSelf();
        expect(el.textContent).not.toContain('Party profiles:');
    });
});

describe('community buff levels stop where the game does', () => {
    test('the input offers 20, which is what a maxed buff reads in game', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), skillingMode: true });

        const html = editor._renderCommunityBuffsSection({ communityBuffLevels: { experience: 12 } });

        expect(html).toContain('max="20"');
        expect(html).not.toContain('max="30"');
    });

    test('a typed level above the cap is clamped to it', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, skillingMode: true });
        el.innerHTML = '<input type="number" data-community-buff="experience" value="30">';
        const dto = { communityBuffLevels: {} };

        editor._wireEditorEvents(el, dto);
        const input = el.querySelector('[data-community-buff]');
        input.dispatchEvent(new Event('change'));

        expect(dto.communityBuffLevels.experience).toBe(20);
        expect(input.value).toBe('20');
    });
});

describe('loadout picker reads the fed store, not this bundle', () => {
    test('renders the dropdown from the bridge store even when this bundle owns an empty copy', () => {
        // The direct import (mocked empty above) is the packaged bundle's own,
        // never-fed copy; a naive read of it hides the picker. The picker must
        // list what the bridge store — the one the websocket feeds — actually has.
        bridge.snapshots = [
            { name: 'Bruteforce', actionTypeHrid: '/action_types/combat' },
            { name: 'Everything', actionTypeHrid: null },
        ];
        const { el } = editorWithStrangers();

        const select = el.querySelector('#mwi-csim-loadout-select');
        expect(select).toBeTruthy();
        expect(select.textContent).toContain('Bruteforce');
        // An All Skills loadout is skilling only; the combat picker does not offer it
        expect(select.textContent).not.toContain('Everything');
    });

    test('a non-combat loadout is filtered out of the combat picker', () => {
        bridge.snapshots = [{ name: 'Milking', actionTypeHrid: '/action_types/milking' }];
        const { el } = editorWithStrangers();

        // Only a skilling loadout exists, so there is nothing combat to pick.
        expect(el.querySelector('#mwi-csim-loadout-select')).toBeFalsy();
    });

    test('no picker when the fed store has no loadouts at all', () => {
        const { el } = editorWithStrangers();
        expect(el.querySelector('#mwi-csim-loadout-select')).toBeFalsy();
    });
});

/**
 * The Loadout dropdown reset to "Current Gear" every time the panel opened, so a
 * character who sims one build reselected it on every run. The selection is
 * remembered per character and re-applied through the same path a manual pick
 * takes — and only for this character's own DTO.
 */
describe('the editor is built for one character', () => {
    test('a switch inside the DTO build leaves the editor unbuilt rather than holding the wrong gear', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });

        let release;
        game.buildHold = new Promise((resolve) => {
            release = resolve;
        });
        const building = editor.initEditor();
        game.charId = 'iron';
        game.buildHold = null;
        release();
        await building;

        // Adopting would have left the departing character's gear, levels and
        // house in the panel, with nothing to rebuild it — and a sim run from
        // there reports another character's numbers as a measurement
        expect(editor._editorInitialized).toBe(false);
        expect(editor._editedDTOs).toBeNull();

        // and the next build, for whoever is current, still works
        await editor.initEditor();
        expect(editor._editorInitialized).toBe(true);
    });

    test('a scenario adopted while a party rebuild is out is not overwritten by it', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });

        let release;
        game.buildHold = new Promise((resolve) => {
            release = resolve;
        });
        const rebuilding = editor.resetToParty();
        // The user imports players while the party build is still out
        editor.importPlayers([emptyDTO('stranger1')], ['Stranger A']);
        // Keys, not names: the mocked build hands back the very playerInfo array
        // the editor holds, so the import's push would show up in either case
        const importedKeys = Object.keys(editor._editedDTOs).sort();
        game.buildHold = null;
        release();
        await rebuilding;

        expect(importedKeys).toHaveLength(3);
        expect(Object.keys(editor._editedDTOs).sort()).toEqual(importedKeys);
    });

    test('a build with no character logged in either side is still adopted', async () => {
        // The guard compares the id, it does not require one: a pre-login
        // build must not be refused for having none
        game.charId = null;
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });

        await editor.initEditor();

        expect(editor._editorInitialized).toBe(true);
    });
});

describe('the loadout selection is remembered', () => {
    const openEditor = async (options = {}) => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, ...options });
        await editor.initEditor();
        return { el, editor };
    };

    const named = (name) => ({ name, actionTypeHrid: '/action_types/combat' });

    it.each([
        { when: 'never picked', saved: null, setting: 'Tank', worn: 'Tank' },
        { when: 'picked', saved: 'Mage', setting: 'Tank', worn: 'Mage' },
        { when: 'picked Current Gear', saved: '', setting: 'Tank', worn: '' },
        { when: 'setting blank', saved: null, setting: '', worn: '' },
        { when: 'loadout gone', saved: null, setting: 'Sold', worn: '' },
        { when: 'setting changed later', saved: null, setting: 'Tank', then: 'Mage', worn: 'Mage' },
    ])('first opening takes the setting loadout: $when', async ({ saved, setting, then, worn }) => {
        bridge.snapshots = [named('Tank'), named('Mage')];
        settings.values.delete('simEditorLoadoutName');
        if (saved !== null) settings.values.set('simEditorLoadoutName', saved);
        let value = setting;
        const spy = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'combatSim_defaultLoadout' ? value : fallback));
        let { editor } = await openEditor();
        if (then) {
            value = then;
            ({ editor } = await openEditor());
        }
        spy.mockRestore();

        expect(editor.getSelectedLoadoutName()).toBe(worn);
        // Applying the setting is not a pick
        expect(settings.values.get('simEditorLoadoutName') ?? null).toBe(saved);
    });

    it.each([
        { when: 'untouched', edit: false, worn: 'Tank' },
        { when: 'edited meanwhile', edit: true, worn: '' },
    ])('loadouts that load after the editor opens: $when', async ({ edit, worn }) => {
        settings.values.delete('simEditorLoadoutName');
        let loaded;
        const wait = new Promise((resolve) => (loaded = resolve));
        bridge.snapshots = [];
        bridge.late = { snapshotsReady: false, whenReady: () => wait };
        const spy = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'combatSim_defaultLoadout' ? 'Tank' : fallback));
        const { editor } = await openEditor();
        if (edit) editor.getEditedDTOs().player1.attackLevel = 150;
        bridge.snapshots = [named('Tank')];
        loaded(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        spy.mockRestore();
        bridge.late = null;

        expect(editor.getSelectedLoadoutName()).toBe(worn);
    });

    it.each([
        { reset: 'resetToSelf', saved: null, stored: null },
        { reset: 'resetToParty', saved: null, stored: null },
        { reset: 'resetToSelf', saved: 'Tank', stored: '' },
        { reset: 'resetToParty', saved: 'Tank', stored: '' },
    ])('$reset over a saved pick of $saved stores $stored', async ({ reset, saved, stored }) => {
        bridge.snapshots = [named('Tank')];
        settings.values.delete('simEditorLoadoutName');
        if (saved !== null) settings.values.set('simEditorLoadoutName', saved);
        const { editor } = await openEditor();

        await editor[reset]();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(settings.values.get('simEditorLoadoutName') ?? null).toBe(stored);
    });

    test("a build opened while the saved pick is being read is not given this character's loadout", async () => {
        bridge.snapshots = [named('Tank')];
        settings.values.set('simEditorLoadoutName', 'Tank');
        const { editor } = await openEditor();
        const applied = bridge.applied.length;
        let release;
        settings.hold = new Promise((resolve) => (release = resolve));
        const restoring = editor._restoreLoadoutMemory();

        editor.openWithExternalDTO(structuredClone(editor.getEditedDTOs().player1), 'Someone');
        settings.hold = null;
        release();
        await restoring;

        expect(bridge.applied).toHaveLength(applied);
        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('picking one stores it, and the next opening applies it', async () => {
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        const first = await openEditor();
        const select = first.el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Bruteforce';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        const { el, editor } = await openEditor();

        expect(editor.getSelectedLoadoutName()).toBe('Bruteforce');
        expect(bridge.applied.map((entry) => entry?.name ?? entry)).toContain('Bruteforce');
        expect(el.querySelector('#mwi-csim-loadout-select').value).toBe('Bruteforce');
    });

    test('a remembered All Skills pick is not re-applied or re-saved by the combat editor', async () => {
        settings.values.set('simEditorLoadoutName', 'Everything');
        bridge.snapshots = [
            { name: 'Everything', actionTypeHrid: '', isDefault: true },
            { name: 'Bruteforce', actionTypeHrid: '/action_types/combat' },
        ];

        const { editor } = await openEditor();

        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(bridge.applied).toEqual([]);
        expect(editor.applyLoadoutByName(bridge.snapshots[0])).toBe(false);
        expect(editor.applyLoadoutByName('Bruteforce')).toBe(true);
    });

    test('a dropdown pick wears the combat loadout, not an All Skills loadout of the same name', async () => {
        const allSkills = { id: 1, name: 'Main', actionTypeHrid: '', isDefault: true, ordinal: 0 };
        const combat = { id: 2, name: 'Main', actionTypeHrid: '/action_types/combat', ordinal: 1 };
        bridge.snapshots = [allSkills, combat];
        const { el, editor } = await openEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Main';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(bridge.applied.at(-1)).toBe(combat);
        expect(editor.getLoadoutIdFor('player1')).toBe('2');
    });

    test('the second of two same-named combat loadouts can be picked and stays shown', async () => {
        const first = { id: 10, name: 'Tank', actionTypeHrid: '/action_types/combat' };
        const second = { id: 11, name: 'Tank', actionTypeHrid: '/action_types/combat' };
        bridge.snapshots = [first, second];
        const { el, editor } = await openEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.selectedIndex = 2;
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(bridge.applied.at(-1)).toBe(second);
        expect(editor.getLoadoutIdFor('player1')).toBe('11');
        const shown = el.querySelectorAll('#mwi-csim-loadout-select option[selected]');
        expect(shown).toHaveLength(1);
        expect(shown[0].dataset.snapshotId).toBe('11');
    });

    test('Reset to Me after a dropdown pick shows Current Gear, not the loadout picked before', async () => {
        bridge.snapshots = [{ id: 10, name: 'Tank', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Tank';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();
        expect(editor.getLoadoutIdFor('player1')).toBe('10');

        el.querySelector('[data-reset-players="self"]').click();

        const shown = el.querySelectorAll('#mwi-csim-loadout-select option[selected]');
        expect([...shown].map((option) => option.value)).toEqual(['']);
    });

    test("only the player's own tab keeps worn gear in a loadout's blank slots", async () => {
        const tank = { id: 10, name: 'Tank', actionTypeHrid: '/action_types/combat' };
        bridge.snapshots = [tank];
        const { editor } = await openEditor();
        bridge.options = [];
        editor.applyLoadoutByName(tank);
        expect(bridge.options.map((o) => o?.keepWorn)).toContain(true);
        expect(bridge.options.every((o) => o?.keepWorn)).toBe(true);

        editor._editedDTOs.player2 = structuredClone(editor._editedDTOs.player1);
        editor._activeEditPlayer = 'player2';
        bridge.options = [];
        editor.applyLoadoutByName(tank);
        expect(bridge.options.length).toBeGreaterThan(0);
        expect(bridge.options.some((o) => o?.keepWorn)).toBe(false);
    });

    test('a loadout renamed since it was applied shows under its new name, once', async () => {
        const tank = { id: 10, name: 'Tank', actionTypeHrid: '/action_types/combat' };
        bridge.snapshots = [tank, { id: 11, name: 'Other', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        expect(editor.applyLoadoutByName(tank)).toBe(true);

        bridge.snapshots = [{ ...tank, name: 'Tank 2' }, bridge.snapshots[1]];
        editor.renderEditor();

        const shown = el.querySelectorAll('#mwi-csim-loadout-select option[selected]');
        expect(shown).toHaveLength(1);
        expect(shown[0].dataset.snapshotId).toBe('10');
        expect(el.querySelector('#mwi-csim-loadout-select').textContent).not.toContain('no longer saved');
    });

    test('a name applied in the combat editor resolves past a skilling loadout that shares it', async () => {
        const skilling = { id: 5, name: 'Main', actionTypeHrid: '/action_types/milking' };
        const combat = { id: 6, name: 'Main', actionTypeHrid: '/action_types/combat' };
        bridge.snapshots = [skilling, combat];
        const { editor } = await openEditor();

        expect(editor.applyLoadoutByName('Main')).toBe(true);
        expect(bridge.applied.at(-1)).toBe(combat);
    });

    test('a loadout that no longer exists falls back to current gear, silently', async () => {
        settings.values.set('simEditorLoadoutName', 'Deleted');
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];

        const { editor } = await openEditor();

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('a pick whose snapshot is gone is not recorded or remembered', async () => {
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        // Deleted between the render and the pick: the option is still in the DOM
        bridge.snapshots = [];

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Bruteforce';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(editor.getLoadoutNameFor('player1')).toBe('');
        expect(settings.values.get('simEditorLoadoutName')).toBeUndefined();
    });

    test('a worn loadout that is no longer saved is shown, not passed off as Current Gear', async () => {
        bridge.snapshots = [
            { name: 'Alpha', actionTypeHrid: '/action_types/combat' },
            { name: 'Bravo', actionTypeHrid: '/action_types/combat' },
        ];
        const { el, editor } = await openEditor();
        const pick = async (name) => {
            const select = el.querySelector('#mwi-csim-loadout-select');
            select.value = name;
            select.dispatchEvent(new Event('change'));
            await Promise.resolve();
        };
        await pick('Alpha');

        bridge.snapshots = [{ name: 'Bravo', actionTypeHrid: '/action_types/combat' }];
        editor.renderEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        expect(select.querySelector('option[selected]').value).toBe('Alpha');
        expect(select.querySelector('option[selected]').textContent).toBe('Alpha (no longer saved)');
        expect(editor.getLoadoutNameFor('player1')).toBe('Alpha');

        // Another pick from there works as normal and drops the stale entry
        await pick('Bravo');
        expect(editor.getLoadoutNameFor('player1')).toBe('Bravo');
        expect(el.querySelector('#mwi-csim-loadout-select').textContent).not.toContain('no longer saved');
    });

    test('the no-longer-saved entry escapes the name and Current Gear still reverts', async () => {
        const odd = 'A"<b>x';
        bridge.snapshots = [
            { name: odd, actionTypeHrid: '/action_types/combat' },
            { name: 'Bravo', actionTypeHrid: '/action_types/combat' },
        ];
        const { el, editor } = await openEditor();
        editor.applyLoadoutByName(odd);
        bridge.snapshots = [{ name: 'Bravo', actionTypeHrid: '/action_types/combat' }];
        editor.renderEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        expect(select.querySelector('option[selected]').value).toBe(odd);
        expect(select.querySelector('b')).toBeNull();

        select.value = '';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();
        expect(editor.getLoadoutNameFor('player1')).toBe('');
        expect(el.querySelector('#mwi-csim-loadout-select').value).toBe('');
    });

    test('a loadout whose name has a quote and a bracket can be selected and applied', async () => {
        const odd = 'Q"<i>x';
        bridge.snapshots = [{ name: odd, actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        expect(select.querySelector('i')).toBeNull();
        select.value = odd;
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(bridge.applied.map((entry) => entry?.name ?? entry)).toContain(odd);
        expect(editor.getSelectedLoadoutName()).toBe(odd);
    });

    test('the picker stays when every combat loadout was deleted but one is still worn', async () => {
        bridge.snapshots = [{ name: 'Alpha', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        editor.applyLoadoutByName('Alpha');
        bridge.snapshots = [];
        editor.renderEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        expect(select).toBeTruthy();
        expect(select.querySelector('option[selected]').textContent).toBe('Alpha (no longer saved)');

        select.value = '';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();
        expect(editor.getLoadoutNameFor('player1')).toBe('');
        expect(el.querySelector('#mwi-csim-loadout-select')).toBeFalsy();
    });

    test('going back to Current Gear is remembered too', async () => {
        settings.values.set('simEditorLoadoutName', 'Bruteforce');
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        expect(editor.getSelectedLoadoutName()).toBe('Bruteforce');

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = '';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(settings.values.get('simEditorLoadoutName')).toBe('');
    });

    test('an imported or profile-simmed stranger keeps their own gear', async () => {
        // `_selfHrid` is null for an external DTO, which is what says the stored
        // loadout is not theirs to wear
        settings.values.set('simEditorLoadoutName', 'Bruteforce');
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.openWithExternalDTO(emptyDTO('them'), 'Stranger');

        await editor._restoreLoadoutMemory();

        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(bridge.applied).toEqual([]);
    });

    test('a switch inside the read leaves the arriving character’s editor alone', async () => {
        settings.values.set('simEditorLoadoutName', 'Bruteforce');
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });

        let release;
        settings.hold = new Promise((resolve) => {
            release = resolve;
        });
        const restoring = editor._restoreLoadoutMemory();
        game.charId = 'iron';
        settings.hold = null;
        release();
        await restoring;

        // Applying it would have simmed the arriving character in the departing
        // one's gear, and stored that name as the arriving character's memory
        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(bridge.applied).toEqual([]);
    });

    test('the lab editor drives the dropdown itself and is left out', async () => {
        settings.values.set('simEditorLoadoutName', 'Bruteforce');
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];

        const { editor } = await openEditor({ labMode: true });

        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(bridge.applied).toEqual([]);
    });

    test('Reset to Current forgets it, so the next opening is current gear', async () => {
        settings.values.set('simEditorLoadoutName', 'Bruteforce');
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        const { editor } = await openEditor();

        editor.resetToSelf();
        await Promise.resolve();

        expect(settings.values.get('simEditorLoadoutName')).toBe('');
    });

    test('a loadout that legitimately differs from current gear is not marked edited', async () => {
        // The mocked apply mutates the DTO the way the real one would — the
        // loadout's main hand differs from current gear's (none)
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        bridge.mutate = (dto) => {
            dto.equipment = {
                ...dto.equipment,
                '/equipment_types/main_hand': { hrid: '/items/steel_sword', enhancementLevel: 5 },
            };
        };
        const { el, editor } = await openEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Bruteforce';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        // Selecting the loadout alone must not read as an edit: the label is
        // just the loadout's name, with no diff appended
        expect(editor.generateSimLabel()).toBe('Bruteforce');
    });

    test('a hand edit made after selecting a loadout still shows in the label', async () => {
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        bridge.mutate = (dto) => {
            dto.equipment = {
                ...dto.equipment,
                '/equipment_types/main_hand': { hrid: '/items/steel_sword', enhancementLevel: 5 },
            };
        };
        const { el, editor } = await openEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Bruteforce';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        // A change made after the loadout was applied is a real edit, on top
        // of the loadout the plan was picked from
        editor.getEditedDTOs().player1.attackLevel = 123;

        const label = editor.generateSimLabel();
        expect(label).not.toBe('Bruteforce');
        expect(label).toContain('Bruteforce');
    });

    test('a loadout applied on self is not claimed by another member’s Solo label', async () => {
        // The selection is panel-wide, the application per player: player2
        // never wore it, so its label and metadata must not name it
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        bridge.mutate = (dto) => {
            dto.equipment = {
                ...dto.equipment,
                '/equipment_types/main_hand': { hrid: '/items/steel_sword', enhancementLevel: 5 },
            };
        };
        const { el, editor } = await openEditor();

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Bruteforce';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(editor.getLoadoutNameFor('player1')).toBe('Bruteforce');
        expect(editor.getLoadoutNameFor('player2')).toBe('');
        expect(editor.generateSimLabel('player2')).not.toContain('Bruteforce');
    });

    test('each player keeps the name of the loadout it actually wore', async () => {
        // A applied on player1, then B on player2: the panel-wide selection
        // says B, but player1's Solo run wore A
        bridge.snapshots = [
            { name: 'Alpha', actionTypeHrid: '/action_types/combat' },
            { name: 'Bravo', actionTypeHrid: '/action_types/combat' },
        ];
        const { el, editor } = await openEditor();
        const pick = async (name) => {
            const select = el.querySelector('#mwi-csim-loadout-select');
            select.value = name;
            select.dispatchEvent(new Event('change'));
            await Promise.resolve();
        };

        await pick('Alpha');
        editor._activeEditPlayer = 'player2';
        await pick('Bravo');

        expect(editor.getLoadoutNameFor('player1')).toBe('Alpha');
        expect(editor.getLoadoutNameFor('player2')).toBe('Bravo');
    });

    test('a Current Gear pick on another tab does not hide a loadout this player still wears', async () => {
        // Alpha applied to player1, then player2's dropdown set to Current
        // Gear: that clears the panel-wide selection but player1's DTO still
        // wears Alpha, so a per-sweep Current Gear pick for player1 must see it
        bridge.snapshots = [{ name: 'Alpha', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        const pick = async (name) => {
            const select = el.querySelector('#mwi-csim-loadout-select');
            select.value = name;
            select.dispatchEvent(new Event('change'));
            await Promise.resolve();
        };

        await pick('Alpha');
        editor._activeEditPlayer = 'player2';
        editor.renderEditor();
        await pick('');

        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(editor.getLoadoutNameFor('player1')).toBe('Alpha');
        expect(editor.getLoadoutNameFor('player2')).toBe('');

        // Back on player1's tab the dropdown shows what that tab wears
        editor._activeEditPlayer = 'player1';
        editor.renderEditor();
        expect(el.querySelector('#mwi-csim-loadout-select').value).toBe('Alpha');
    });

    test('opening an external build forgets the previous scenario’s applied loadouts', async () => {
        // A leftover record for player1 would label the unrelated external
        // build with the old loadout
        bridge.snapshots = [{ name: 'Alpha', actionTypeHrid: '/action_types/combat' }];
        const { el, editor } = await openEditor();
        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Alpha';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();
        expect(editor.getLoadoutNameFor('player1')).toBe('Alpha');

        editor.openWithExternalDTO(emptyDTO('them'), 'Stranger');

        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(editor.getLoadoutNameFor('player1')).toBe('');
    });

    test('a player reverted to current gear no longer claims the loadout it dropped', async () => {
        // player1 wears Alpha, goes back to Current Gear, then player2 takes
        // Bravo: the selection is non-empty again, but player1 wears nothing
        bridge.snapshots = [
            { name: 'Alpha', actionTypeHrid: '/action_types/combat' },
            { name: 'Bravo', actionTypeHrid: '/action_types/combat' },
        ];
        const { el, editor } = await openEditor();
        const pick = async (name) => {
            const select = el.querySelector('#mwi-csim-loadout-select');
            select.value = name;
            select.dispatchEvent(new Event('change'));
            await Promise.resolve();
        };

        await pick('Alpha');
        await pick('');
        editor._activeEditPlayer = 'player2';
        await pick('Bravo');

        expect(editor.getLoadoutNameFor('player1')).toBe('');
        expect(editor.getLoadoutNameFor('player2')).toBe('Bravo');
    });

    test('an edit made before selecting a loadout, to a field it does not replace, still shows', async () => {
        // The loadout replaces the main hand; defense is a what-if edit the
        // loadout leaves alone, so it must not be absorbed into the baseline
        // the label diffs against
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        bridge.mutate = (dto) => {
            dto.equipment = {
                ...dto.equipment,
                '/equipment_types/main_hand': { hrid: '/items/steel_sword', enhancementLevel: 5 },
            };
        };
        const { el, editor } = await openEditor();

        editor.getEditedDTOs().player1.defenseLevel = 7;

        const select = el.querySelector('#mwi-csim-loadout-select');
        select.value = 'Bruteforce';
        select.dispatchEvent(new Event('change'));
        await Promise.resolve();

        expect(editor.generateSimLabel()).toContain('Defense');
    });
});

/**
 * The panel-wide Loadout dropdown is applied to whichever player is self
 * (or, with no self, the active tab) — see getLoadoutNameFor(). Replacing
 * that same player's build must not leave the dropdown still claiming they
 * wear a loadout the fresh import never had; replacing someone else must
 * leave it alone, since it still describes self's own untouched build.
 */
describe('replacing the loadout-selected player clears the panel-wide selection', () => {
    test('replacing the self player who wears the selected loadout resets it to Current Gear', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.resetToSelf(); // self = active = player1
        editor._selectedLoadoutName = 'Bruteforce';

        editor.replacePlayer('player1', emptyDTO('ignored'), 'Fresh Build');

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('replacing a different party member leaves the selection alone', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        editor._selfHrid = 'player1';
        editor._selectedLoadoutName = 'Bruteforce';

        editor.replacePlayer('player2', emptyDTO('ignored'), 'Fresh B');

        expect(editor.getSelectedLoadoutName()).toBe('Bruteforce');
    });

    test('with no self player, replacing the active tab (which the dropdown then applies to) clears it too', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        // No self — the dropdown applies to whichever tab is active, which
        // importPlayers left on the last-added player
        expect(editor.getSelfHrid()).toBeNull();
        expect(editor.getActiveEditPlayer()).toBe('player2');
        editor._selectedLoadoutName = 'Bruteforce';

        editor.replacePlayer('player2', emptyDTO('ignored'), 'Fresh B');

        expect(editor.getSelectedLoadoutName()).toBe('');
    });
});

/**
 * The same panel-wide-selection hygiene replacePlayer got, for the ×
 * remove-player button: removing whichever player the Loadout dropdown
 * currently applies to (self, or the active tab with no self) must not
 * leave the dropdown claiming a build that no longer exists to wear it.
 */
describe('removing the loadout-selected player clears the panel-wide selection', () => {
    test('removing the self player who wears the selected loadout resets it to Current Gear', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.resetToSelf(); // self = active = player1
        editor.importPlayers([emptyDTO('player2')], ['B']); // a second player so the roster survives the removal
        editor._selfHrid = 'player1';
        editor._selectedLoadoutName = 'Bruteforce';
        editor.renderEditor();

        el.querySelector('[data-remove-player="player1"]').click();

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('removing a different party member leaves the selection alone', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        editor._selfHrid = 'player1';
        editor._selectedLoadoutName = 'Bruteforce';
        editor.renderEditor();

        el.querySelector('[data-remove-player="player2"]').click();

        expect(editor.getSelectedLoadoutName()).toBe('Bruteforce');
    });

    test('with no self player, removing the active tab (which the dropdown then applies to) clears it too', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        expect(editor.getSelfHrid()).toBeNull();
        expect(editor.getActiveEditPlayer()).toBe('player2');
        editor._selectedLoadoutName = 'Bruteforce';

        el.querySelector('[data-remove-player="player2"]').click();

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('removing the last player (emptying the roster) also clears it', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.resetToSelf(); // self = active = player1, the only player loaded
        editor._selectedLoadoutName = 'Bruteforce';

        el.querySelector('[data-remove-player="player1"]').click();

        expect(editor.getSelectedLoadoutName()).toBe('');
    });
});

/**
 * The self/active guess `wasLoadoutTarget` used to make is wrong once a
 * self-loaded player has switched tabs, applied the loadout to a *different*
 * party member's build there, and switched back — the dropdown then targets
 * that other tab, not self. `getLoadoutNameFor` (backed by
 * `_loadoutAppliedNames`, the map `_applyLoadoutToDTO` actually writes to)
 * knows the real target regardless of which tab is active when the player
 * is later replaced or removed.
 */
describe('the loadout target can be a non-self tab, even with self loaded', () => {
    test('replacing the tab the loadout was actually applied to clears the selection', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        editor._selfHrid = 'player1';
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        // Apply the loadout while player2's tab is active — self stays player1
        editor._activeEditPlayer = 'player2';
        editor.applyLoadoutByName('Bruteforce');
        expect(editor.getLoadoutNameFor('player2')).toBe('Bruteforce');
        // Switch back to self's own tab before replacing player2, as a user
        // checking someone else's build then returning to their own would
        editor._activeEditPlayer = 'player1';

        editor.replacePlayer('player2', emptyDTO('ignored'), 'Fresh B');

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('removing that same tab also clears the selection', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        editor._selfHrid = 'player1';
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        editor._activeEditPlayer = 'player2';
        editor.applyLoadoutByName('Bruteforce');
        editor._activeEditPlayer = 'player1';
        editor.renderEditor();

        el.querySelector('[data-remove-player="player2"]').click();

        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('replacing self while the loadout targets the other tab leaves the selection alone', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1'), emptyDTO('player2')], ['A', 'B']);
        editor._selfHrid = 'player1';
        bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
        editor._activeEditPlayer = 'player2';
        editor.applyLoadoutByName('Bruteforce');
        editor._activeEditPlayer = 'player1';

        editor.replacePlayer('player1', emptyDTO('ignored'), 'Fresh A');

        expect(editor.getSelectedLoadoutName()).toBe('Bruteforce');
    });
});

describe('a loadout handed over as a snapshot', () => {
    test('is applied as given, not looked up by a name another loadout shares', () => {
        // The Lab resolves each monster's loadout by the server's id; sent back by name, the editor applied
        // the first of two loadouts called the same thing
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('player1')], ['A']);
        const first = { id: 3, name: 'Lab', actionTypeHrid: '/action_types/combat' };
        const assigned = { id: 7, name: 'Lab', actionTypeHrid: '/action_types/combat' };
        bridge.snapshots = [first, assigned];
        bridge.applied = [];

        expect(editor.applyLoadoutByName(assigned)).toBe(true);

        expect(bridge.applied[0]).toBe(assigned);
        expect(editor.getSelectedLoadoutName()).toBe('Lab');
        expect(editor.getLoadoutNameFor('player1')).toBe('Lab');
    });
});

function engineAchievementTypes(dto) {
    const off = new Set(dto.achievementBuffsOff);
    return dto.achievementCombatBuffs.map((b) => b.typeHrid).filter((t) => !off.has(t));
}

describe('achievements section', () => {
    const damage = { typeHrid: '/buff_types/damage', ratioBoost: 0.02 };
    const wisdom = { typeHrid: '/buff_types/wisdom', flatBoost: 0.05 };

    test('lists the detected achievement buffs, all ticked by default', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });

        const html = editor._renderAchievementsSection({ achievementCombatBuffs: [damage, wisdom] });

        expect(html).toContain('data-achievement-buff="/buff_types/damage"');
        expect(html).toContain('Damage +2%');
        expect(html).toContain('data-achievement-buff="/buff_types/wisdom"');
        expect(html).toMatch(/data-achievement-buff="\/buff_types\/damage" checked/);
        expect(html).toContain('2 active');
    });

    test('a toggled-off buff renders unchecked and drops the active count', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });

        const html = editor._renderAchievementsSection({
            achievementCombatBuffs: [damage, wisdom],
            achievementBuffsOff: ['/buff_types/damage'],
        });

        expect(html).not.toMatch(/data-achievement-buff="\/buff_types\/damage" checked/);
        expect(html).toMatch(/data-achievement-buff="\/buff_types\/wisdom" checked/);
        expect(html).toContain('1 active');
    });

    test('a player with no achievement buffs still gets the scenario section, every tier unticked', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const html = editor._renderAchievementsSection({ achievementCombatBuffs: [] });
        expect(html).toContain('data-achievement-mode="custom"');
        expect(html).toContain('0 active');
        expect(html).not.toMatch(/data-achievement-buff="[^"]+" checked/);
    });

    test('a derived import captions itself as derived from achievements', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const html = editor._renderAchievementsSection({
            achievementCombatBuffs: [damage, wisdom],
            achievementBuffsOff: ['/buff_types/damage'],
            achievementBuffsDerived: true,
        });
        expect(html).toContain('Derived from their completed achievements — adjust if needed.');
    });

    test('a manual import (no derivation) keeps the "set manually" caption', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const html = editor._renderAchievementsSection({
            achievementCombatBuffs: [damage, wisdom],
            achievementBuffsOff: ['/buff_types/damage', '/buff_types/wisdom'],
            achievementBuffsManual: true,
        });
        expect(html).toContain('Not in shared profiles — set manually.');
    });

    test('your own character keeps the live-detected caption', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const html = editor._renderAchievementsSection({ achievementCombatBuffs: [damage, wisdom] });
        expect(html).toContain('From your completed achievements. Untick to sim without one.');
    });

    test('the skilling tab hides it', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), skillingMode: true });
        expect(editor._renderAchievementsSection({ achievementCombatBuffs: [damage] })).toBe('');
    });

    test('unticking excludes the buff; re-ticking restores it', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        el.innerHTML =
            '<input type="checkbox" data-achievement-buff="/buff_types/damage" checked>' +
            '<input type="checkbox" data-achievement-buff="/buff_types/wisdom" checked>';
        const dto = { achievementCombatBuffs: [damage, wisdom], achievementBuffsOff: [] };

        editor._wireEditorEvents(el, dto);
        const dmg = el.querySelector('[data-achievement-buff="/buff_types/damage"]');
        dmg.checked = false;
        dmg.dispatchEvent(new Event('change'));

        expect(dto.achievementBuffsOff).toContain('/buff_types/damage');
        expect(dto.achievementBuffsOff).not.toContain('/buff_types/wisdom');
        expect(editor.getAchievementMode(dto)).toBe('custom');

        dmg.checked = true;
        dmg.dispatchEvent(new Event('change'));
        expect(dto.achievementBuffsOff).not.toContain('/buff_types/damage');
    });

    test('Current, None and Custom resolve the buff set from the loaded player', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const loaded = { hrid: 'player1', achievementCombatBuffs: [damage], achievementBuffsOff: [] };
        editor._originalDTOs = { player1: loaded };
        const dto = structuredClone(loaded);
        editor._editedDTOs = { player1: dto };
        const granted = () => engineAchievementTypes(dto);

        editor.setAchievementScenario(dto, 'none');
        expect(granted()).toEqual([]);
        expect(editor.getAchievementMode(dto)).toBe('none');

        // Custom from the button starts from what the player has right now
        editor.setAchievementScenario(dto, 'current');
        editor.setAchievementScenario(dto, 'custom');
        expect(granted()).toEqual(['/buff_types/damage']);

        // A tier the player has not finished can be switched on
        editor.setAchievementScenario(dto, 'custom', ['/buff_types/damage', '/buff_types/rare_find']);
        expect(granted().sort()).toEqual(['/buff_types/damage', '/buff_types/rare_find']);

        editor.setAchievementScenario(dto, 'current');
        expect(granted()).toEqual(['/buff_types/damage']);
        expect(editor.getAchievementMode(dto)).toBe('current');

        // Back to Custom restores the set made before the detour through Current
        editor.setAchievementScenario(dto, 'custom');
        expect(granted().sort()).toEqual(['/buff_types/damage', '/buff_types/rare_find']);
    });

    test('Custom after None starts from the loaded player, and keeps a custom set made earlier', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const loaded = { hrid: 'player1', achievementCombatBuffs: [damage], achievementBuffsOff: [] };
        editor._originalDTOs = { player1: loaded };
        const dto = structuredClone(loaded);
        editor._editedDTOs = { player1: dto };
        const granted = () => engineAchievementTypes(dto);

        editor.setAchievementScenario(dto, 'none');
        editor.setAchievementScenario(dto, 'custom');
        expect(granted()).toEqual(['/buff_types/damage']);

        editor.setAchievementScenario(dto, 'custom', ['/buff_types/rare_find']);
        editor.setAchievementScenario(dto, 'none');
        editor.setAchievementScenario(dto, 'custom');
        expect(granted()).toEqual(['/buff_types/rare_find']);
    });

    test('with no loaded copy of the player, Current goes back to their own buffs, not a scenario’s', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        editor._originalDTOs = {};
        const dto = { hrid: 'player1', achievementCombatBuffs: [damage], achievementBuffsOff: [] };
        const granted = () => engineAchievementTypes(dto);

        editor.setAchievementScenario(dto, 'custom', ['/buff_types/damage', '/buff_types/rare_find']);
        editor.setAchievementScenario(dto, 'none');
        expect(granted()).toEqual([]);

        editor.setAchievementScenario(dto, 'current');
        expect(granted()).toEqual(['/buff_types/damage']);
        expect(dto.achievementCombatBuffs).toEqual([damage]);
    });

    test('the sim label names a scenario other than Current', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const loaded = { hrid: 'player1', achievementCombatBuffs: [damage], achievementBuffsOff: [] };
        editor._originalDTOs = { player1: loaded };
        const dto = structuredClone(loaded);
        editor._editedDTOs = { player1: dto };
        editor._selfHrid = 'player1';

        expect(editor.generateSimLabel()).toBe('Current Gear');
        editor.setAchievementScenario(dto, 'none');
        expect(editor.generateSimLabel()).toBe('No Achievements');
        editor.setAchievementScenario(dto, 'custom', ['/buff_types/rare_find']);
        expect(editor.generateSimLabel()).toBe('Custom Achievements');
        editor.setAchievementScenario(dto, 'current');
        expect(editor.generateSimLabel()).toBe('Current Gear');
    });
});

describe('scrolls section', () => {
    test('offers the combat scrolls and pre-checks the ones the player carries', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });

        const html = editor._renderScrollsSection({ scrollBuffs: ['/buff_types/damage'] });

        // DPS/loot scrolls and the two dual-purpose ones (wisdom, rare find)
        expect(html).toContain('data-scroll-buff="/buff_types/damage"');
        expect(html).toContain('data-scroll-buff="/buff_types/attack_speed"');
        expect(html).toContain('data-scroll-buff="/buff_types/critical_rate"');
        expect(html).toContain('data-scroll-buff="/buff_types/wisdom"');
        expect(html).toContain('data-scroll-buff="/buff_types/rare_find"');
        // damage is carried, attack speed is not
        expect(html).toMatch(/data-scroll-buff="\/buff_types\/damage" checked/);
        expect(html).not.toMatch(/data-scroll-buff="\/buff_types\/attack_speed" checked/);
        expect(html).toContain('1 active');
    });

    test('the skilling tab hides it — its scroll picker lives elsewhere', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), skillingMode: true });
        expect(editor._renderScrollsSection({ scrollBuffs: [] })).toBe('');
    });

    test('the Lab Sim hides it — labyrinth sims drop scrolls', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), labMode: true });
        expect(editor._renderScrollsSection({ scrollBuffs: ['/buff_types/damage'] })).toBe('');
    });

    test('ticking a scroll adds it to the DTO; unticking removes it', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        el.innerHTML =
            '<input type="checkbox" data-scroll-buff="/buff_types/rare_find">' +
            '<input type="checkbox" data-scroll-buff="/buff_types/wisdom" checked>';
        const dto = { scrollBuffs: ['/buff_types/wisdom'] };

        editor._wireEditorEvents(el, dto);
        const rareFind = el.querySelector('[data-scroll-buff="/buff_types/rare_find"]');
        rareFind.checked = true;
        rareFind.dispatchEvent(new Event('change'));

        expect(dto.scrollBuffs).toContain('/buff_types/rare_find');
        expect(dto.scrollBuffs).toContain('/buff_types/wisdom');

        const wisdom = el.querySelector('[data-scroll-buff="/buff_types/wisdom"]');
        wisdom.checked = false;
        wisdom.dispatchEvent(new Event('change'));

        expect(dto.scrollBuffs).toEqual(['/buff_types/rare_find']);
    });
});

/**
 * Guild shrines in the Configure tab.
 *
 * Two separate numbers live on one row and are easy to confuse: the level
 * *this character* has purchased (the input) and the level the *guild* has
 * built the shrine to (the cap beside it, which is not theirs to set).
 *
 * The freshness half is the reported bug: upgrade the shrines, open the sim,
 * see the old levels, click "Reset to Me", see the new ones. Opening the panel
 * does not rebuild an editor that already exists, so nothing re-read the live
 * levels. It does now — but only for values nobody has edited, because a level
 * typed in by hand is a what-if the user built and has no undo.
 */
describe('guild shrines', () => {
    const FORCE = '/guild_buffs/force_combat';
    const RARITY = '/guild_buffs/rarity_combat';

    const withShrines = () => {
        guild.detailMap = {
            [FORCE]: { hrid: FORCE, shrineHrid: '/guild_shrines/force', isCombat: true, sortIndex: 1 },
            [RARITY]: { hrid: RARITY, shrineHrid: '/guild_shrines/rarity', isCombat: true, sortIndex: 2 },
        };
        guild.levels = { [FORCE]: 3, [RARITY]: 0 };
        guild.caps = { [FORCE]: 9, [RARITY]: 1 };
        game.selfDTO = { ...emptyDTO('player1'), guildShrineLevels: { ...guild.levels }, guildCombatBuffs: [] };
        game.allPlayers.players[0] = { ...game.selfDTO };
    };

    const openEditor = async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        return { el, editor };
    };

    /** The "3 / 9" text of one shrine row */
    const row = (el, buffHrid) => el.querySelector(`[data-guild-buff="${buffHrid}"]`)?.parentElement?.textContent;

    describe('the guild’s built level is shown as a cap', () => {
        test('the purchased level reads against what the guild has built', async () => {
            withShrines();
            const { el } = await openEditor();

            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).value).toBe('3');
            expect(row(el, FORCE)).toContain('/ 9');
            // A shrine the guild built but nobody bought still shows the ceiling
            expect(row(el, RARITY)).toContain('/ 1');
        });

        test('the cap is text, not a second input — it is not the player’s to set', async () => {
            withShrines();
            const { el } = await openEditor();

            expect(el.querySelectorAll('[data-guild-buff]').length).toBe(2);
            const rowEl = el.querySelector(`[data-guild-buff="${FORCE}"]`).parentElement;
            expect(rowEl.querySelectorAll('input').length).toBe(1);
        });

        test('the box can still be typed past the cap — that is the what-if', async () => {
            withShrines();
            const { el } = await openEditor();

            // max is the buff's own ceiling, never the guild's
            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).getAttribute('max')).toBe('20');
        });

        test('a guild level nobody has heard from shows the purchased level alone', async () => {
            withShrines();
            guild.caps = { [FORCE]: null, [RARITY]: null };
            const { el } = await openEditor();

            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).value).toBe('3');
            expect(row(el, FORCE)).not.toContain('/');
        });

        test('an imported stranger gets no cap — this client cannot see their guild', async () => {
            withShrines();
            const { el, editor } = await openEditor();
            editor.importPlayers([{ ...emptyDTO('them'), guildShrineLevels: { [FORCE]: 7 } }], ['Stranger']);

            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).value).toBe('7');
            expect(row(el, FORCE)).not.toContain('/');
        });
    });

    describe('levels follow the game, edits do not', () => {
        test('a shrine bought after the panel opened is read on the next opening', async () => {
            withShrines();
            const { el, editor } = await openEditor();
            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).value).toBe('3');

            guild.levels = { [FORCE]: 6, [RARITY]: 0 };
            expect(editor.refreshFromGame()).toBe(true);

            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).value).toBe('6');
            expect(editor.getEditedDTOs().player1.guildShrineLevels[FORCE]).toBe(6);
        });

        test('a deliberately edited level survives — the scenario is the user’s work', async () => {
            withShrines();
            const { el, editor } = await openEditor();

            // "What would Force 9 buy me?"
            const input = el.querySelector(`[data-guild-buff="${FORCE}"]`);
            input.value = '9';
            input.dispatchEvent(new Event('change'));

            // The guild sells them Force 6 in the meantime
            guild.levels = { [FORCE]: 6, [RARITY]: 0 };
            editor.refreshFromGame();

            expect(editor.getEditedDTOs().player1.guildShrineLevels[FORCE]).toBe(9);
            expect(el.querySelector(`[data-guild-buff="${FORCE}"]`).value).toBe('9');
        });

        test('an untouched shrine still follows the game while another is edited', async () => {
            withShrines();
            const { el, editor } = await openEditor();
            const force = el.querySelector(`[data-guild-buff="${FORCE}"]`);
            force.value = '9';
            force.dispatchEvent(new Event('change'));

            guild.levels = { [FORCE]: 6, [RARITY]: 1 };
            editor.refreshFromGame();

            const levels = editor.getEditedDTOs().player1.guildShrineLevels;
            expect(levels[FORCE]).toBe(9);
            expect(levels[RARITY]).toBe(1);
        });

        test('nothing moved means no redraw, so a half-typed edit is not rebuilt', async () => {
            withShrines();
            const { editor } = await openEditor();

            expect(editor.refreshFromGame()).toBe(false);
        });

        test('the engine’s resolved buffs are rebuilt with the level, not just the number', async () => {
            withShrines();
            const { editor } = await openEditor();

            guild.levels = { [FORCE]: 6, [RARITY]: 0 };
            editor.refreshFromGame();

            expect(editor.getEditedDTOs().player1.guildCombatBuffs).toContainEqual({ from: FORCE, level: 6 });
        });

        test('a reading that never arrived does not zero the levels the DTO was built with', async () => {
            withShrines();
            const { editor } = await openEditor();

            guild.levels = {};
            editor.refreshFromGame();

            expect(editor.getEditedDTOs().player1.guildShrineLevels[FORCE]).toBe(3);
        });
    });

    describe('a saved reading says so', () => {
        test('a hydrated reading is labelled, and points at Reset to Me', async () => {
            withShrines();
            guild.snapshot = { capturedAt: Date.parse('2026-09-01T12:00:00Z'), hydrated: true };
            const { el } = await openEditor();

            expect(el.textContent).toContain('saved reading');
            expect(el.textContent).toContain('Reset to Me');
        });

        test('a live reading is not labelled at all', async () => {
            withShrines();
            const { el } = await openEditor();

            expect(el.textContent).not.toContain('saved reading');
        });
    });
});

describe('saved party loadouts restored after the party was built', () => {
    const profileGear = (gearSource) => ({
        hrid: 'player2',
        name: 'Partner',
        found: true,
        capturedAt: Date.now(),
        gearless: false,
        gearSource,
        loadoutCapturedAt: gearSource === 'loadout' ? Date.now() : null,
    });
    const announce = () => Promise.all([...viewLoadout.restoreListeners].map((listener) => listener(1)));

    beforeEach(() => {
        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'p2', characterName: 'Partner' },
        ];
        game.allPlayers.profileStatus = [profileGear('profile')];
    });

    test('an untouched party built from profile gear is rebuilt with the restored loadout', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        expect(viewLoadout.restoreListeners.size).toBe(1);

        viewLoadout.captured = { p2: { characterId: 'p2', hasLoadout: true, capturedAt: Date.now() } };
        game.allPlayers = { ...game.allPlayers, profileStatus: [profileGear('loadout')] };
        await announce();

        expect(editor.getProfileStatus()[0].gearSource).toBe('loadout');
        expect(el.textContent).toContain('(party loadout,');
        // Nobody wears profile gear any more, so the listener goes
        expect(viewLoadout.restoreListeners.size).toBe(0);
    });

    test('an edited party is left alone and says so', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        editor.getEditedDTOs().player1.attackLevel = 120;

        viewLoadout.captured = { p2: { characterId: 'p2', hasLoadout: true, capturedAt: Date.now() } };
        game.allPlayers = { ...game.allPlayers, profileStatus: [profileGear('loadout')] };
        await announce();

        expect(editor.getEditedDTOs().player1.attackLevel).toBe(120);
        expect(editor.getProfileStatus()[0].gearSource).toBe('profile');
        expect(el.textContent).toContain('Saved party loadouts loaded — Reset to Party to use them.');
    });

    test('a restore with nothing for the members wearing profile gear changes nothing', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        const before = el.innerHTML;

        // Restored for someone else, or a member whose saved reply has no loadout
        viewLoadout.captured = { other: { hasLoadout: true, capturedAt: 1 }, p2: { hasLoadout: false, capturedAt: 1 } };
        await announce();

        expect(el.innerHTML).toBe(before);
        expect(editor.getProfileStatus()[0].gearSource).toBe('profile');
    });

    test('a party whose members all wear loadout gear does not listen, and reset lets go', async () => {
        game.allPlayers.profileStatus = [profileGear('loadout')];
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        await editor.initEditor({ restoreLoadout: false });
        expect(viewLoadout.restoreListeners.size).toBe(0);

        game.allPlayers.profileStatus = [profileGear('profile')];
        await editor.initEditor({ restoreLoadout: false });
        expect(viewLoadout.restoreListeners.size).toBe(1);
        editor.reset();
        expect(viewLoadout.restoreListeners.size).toBe(0);
    });
});

describe('Fetch a party loadout', () => {
    const FETCH_BTN = '[data-fetch-loadout]';

    beforeEach(() => {
        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'a', characterName: 'Ally' },
            { characterID: 'b', characterName: 'Buddy' },
        ];
    });

    describe('a member built from a profile that shows skilling gear', () => {
        const SKILLING = '/items/chance_cape';
        const COMBAT = '/items/royal_water_robe_top';
        const hint = (el) => [...el.querySelectorAll('[data-skilling-profile-hint]')].map((n) => n.textContent);
        const profile = (over = {}) => ({
            hrid: 'player2',
            name: 'Partner',
            found: true,
            capturedAt: Date.now() - 12 * 3600_000,
            gearless: false,
            gearSource: 'profile',
            ...over,
        });

        beforeEach(() => {
            game.itemDetailMap = {
                [SKILLING]: { name: 'Chance Cape', equipmentDetail: { noncombatStats: { gatheringQuantity: 0.1 } } },
                [COMBAT]: { name: 'Royal Water Robe Top', equipmentDetail: { combatStats: { magicAccuracy: 0.1 } } },
            };
            game.allPlayers.players[1].equipment = { '/equipment_types/back': { hrid: SKILLING, enhancementLevel: 0 } };
        });

        test('says which member and points at Fetch', async () => {
            viewLoadout.available = true;
            game.allPlayers.profileStatus = [profile()];
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            await editor.initEditor();

            expect(hint(el)).toEqual([
                "Partner's gear is from their profile (12 h old), which shows skilling gear. Press Fetch for their party loadout.",
            ]);
        });

        test('a build without View Loadout says to reopen the profile instead', async () => {
            viewLoadout.available = false;
            game.allPlayers.profileStatus = [profile()];
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            await editor.initEditor();

            expect(hint(el)[0]).toContain('Open their profile in game while they wear combat gear.');
        });

        test('nothing to say for combat gear, for a fetched loadout, or for a self player', async () => {
            viewLoadout.available = true;
            game.allPlayers.profileStatus = [profile({ gearSource: 'loadout', loadoutCapturedAt: Date.now() })];
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            await editor.initEditor();
            expect(hint(el)).toEqual([]);

            game.allPlayers.profileStatus = [profile()];
            game.allPlayers.players[1].equipment = { '/equipment_types/body': { hrid: COMBAT, enhancementLevel: 0 } };
            const el2 = document.createElement('div');
            const editor2 = new SimEditor({ editorEl: el2 });
            await editor2.initEditor();
            expect(hint(el2)).toEqual([]);
        });

        test('a skilling tool slot alone is not flagged', async () => {
            viewLoadout.available = true;
            game.allPlayers.profileStatus = [profile()];
            game.allPlayers.players[1].equipment = {
                '/equipment_types/alchemy_tool': { hrid: SKILLING, enhancementLevel: 0 },
            };
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            await editor.initEditor();
            expect(hint(el)).toEqual([]);
        });
    });

    test('Fetch (the Fetch button, a reply that reloads the party)', async () => {
        viewLoadout.available = true;
        viewLoadout.captured = { a: { capturedAt: 1 } };
        viewLoadout.result = { status: 'done', entry: { characterId: 'b', name: 'Buddy', hasLoadout: true } };
        game.allPlayers.profileStatus = [
            {
                hrid: 'player2',
                name: 'Partner',
                found: true,
                capturedAt: Date.now(),
                gearless: false,
                gearSource: 'loadout',
                loadoutCapturedAt: Date.now(),
            },
        ];
        const calls = [];
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, onRosterReloaded: () => calls.push('reloaded') });
        await editor.initEditor();
        expect(calls).toHaveLength(0);
        el.querySelector('[data-fetch-loadout]').click();
        await vi.waitFor(() => expect(el.textContent).toContain("Fetched Buddy's party loadout."));
        expect(calls).toHaveLength(1);
    });

    test('is not offered after Replace party, whose roster is not the game party, and returns on Reset to Party', async () => {
        viewLoadout.available = true;
        viewLoadout.captured = {};
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();
        expect(el.querySelector(FETCH_BTN)).not.toBeNull();

        game.parseImport = () => ({
            players: [emptyDTO('player1'), emptyDTO('player2')],
            names: ['Pasted One', 'Pasted Two'],
            skipped: [],
        });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-replace-party').click();
        expect(el.querySelector(FETCH_BTN)).toBeNull();

        await editor.resetToParty();
        expect(el.querySelector(FETCH_BTN)).not.toBeNull();
    });

    test('a damaged slot in a pasted party is named after Replace party and after Replace one player', async () => {
        // As `parseShykaiImport` answers a paste whose slot 1 is damaged
        game.parseImport = () => ({
            players: [emptyDTO('player2')],
            names: ['Pal'],
            skipped: [],
            notes: [{ slot: 1, damaged: true, text: 'Slot 1 could not be read and was left out' }],
        });

        for (const button of ['#mwi-csim-import-replace-party', '#mwi-csim-import-replace']) {
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            await editor.initEditor();
            el.querySelector('#mwi-csim-import-text').value = 'whatever';
            el.querySelector(button).click();
            expect(el.textContent).toContain('Slot 1 could not be read and was left out');
        }
    });

    test('stays after Replace party when the paste is the party you are in now (an older export of it)', async () => {
        viewLoadout.available = true;
        viewLoadout.captured = {};
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        game.parseImport = () => ({
            players: [emptyDTO('player1'), emptyDTO('player2'), emptyDTO('player3')],
            names: ['Milkman', 'ally', 'Buddy'],
            skipped: [],
        });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-replace-party').click();
        expect(el.querySelector(FETCH_BTN)).not.toBeNull();
    });

    test('is not offered on a game build without View Loadout, and nothing is requested', async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.querySelector(FETCH_BTN)).toBeNull();
        expect(await editor.fetchPartyMemberLoadout()).toBeNull();
        expect(viewLoadout.fetches).toEqual([]);
    });

    test('names the next member without a capture, and one click asks for that one member only', async () => {
        viewLoadout.available = true;
        viewLoadout.captured = { a: { capturedAt: 1 } };
        viewLoadout.result = { status: 'done', entry: { characterId: 'b', name: 'Buddy', hasLoadout: true } };
        game.allPlayers.profileStatus = [
            {
                hrid: 'player2',
                name: 'Partner',
                found: true,
                capturedAt: Date.now(),
                gearless: false,
                gearSource: 'loadout',
                loadoutCapturedAt: Date.now(),
            },
        ];
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.querySelector(FETCH_BTN).textContent).toBe("Fetch Buddy's loadout (1/2)");
        el.querySelector(FETCH_BTN).click();
        await vi.waitFor(() => expect(el.textContent).toContain("Fetched Buddy's party loadout."));

        expect(viewLoadout.fetches).toEqual([
            { member: { characterID: 'b', characterName: 'Buddy' }, context: 'party', kind: '' },
        ]);
        expect(el.textContent).toContain('(party loadout,');
        expect(el.querySelector('[data-edit-tab="player2"]').getAttribute('title')).toContain(
            'gear from party loadout'
        );
    });

    test('offers a refetch of the oldest capture once everyone has one', async () => {
        viewLoadout.available = true;
        viewLoadout.captured = { a: { capturedAt: 50 }, b: { capturedAt: 10 } };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.querySelector(FETCH_BTN).textContent).toBe("Refetch Buddy's loadout (2/2)");
    });

    test('says so when the member did not answer', async () => {
        viewLoadout.available = true;
        viewLoadout.result = { status: 'no_reply', entry: null };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        const reset = vi.spyOn(editor, 'resetToParty');
        await editor.fetchPartyMemberLoadout();
        expect(el.textContent).toContain("No reply for Ally's loadout.");
        // Nothing arrived, so the user's editor changes stay
        expect(reset).not.toHaveBeenCalled();
    });

    test('a scenario change while the fetch is pending is not overwritten by its reply', async () => {
        // Regression: fetchPartyMemberLoadout's own character-switch guard did
        // not cover the user importing players, resetting to self, or opening
        // an external DTO while the reply was still out — a successful reply
        // called resetToParty() unconditionally and threw the newer scenario away.
        viewLoadout.available = true;
        viewLoadout.hang = true;
        viewLoadout.result = { status: 'done', entry: { characterId: 'a', name: 'Ally', hasLoadout: true } };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        const reset = vi.spyOn(editor, 'resetToParty');
        const fetchPromise = editor.fetchPartyMemberLoadout();

        // The user moves on to a different scenario before the reply lands
        editor.importPlayers([emptyDTO('stranger1')], ['Stranger A']);
        const importedNames = editor._editedPlayerInfo.map((p) => p.name);

        viewLoadout.pendingResolve();
        await fetchPromise;

        expect(reset).not.toHaveBeenCalled();
        // The imported roster is still what is loaded — resetToParty must not
        // have overwritten it with the party the fetch was originally for
        expect(editor._editedPlayerInfo.map((p) => p.name)).toEqual(importedNames);
        // The discarded reply still redraws: the import drew mid-fetch, so its
        // "Fetching…" note and disabled Fetch state must not linger
        expect(el.textContent).not.toContain('Fetching');
        expect(editor._loadoutFetchNote).toBe('');
    });

    test('is not offered solo', async () => {
        viewLoadout.available = true;
        game.battleParty = null;
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor();

        expect(el.querySelector(FETCH_BTN)).toBeNull();
    });
});

describe('onRender: the owner follows the roster', () => {
    test('fires after every render, including the one an import makes, and sees the new roster', () => {
        const el = document.createElement('div');
        const seen = [];
        const editor = new SimEditor({
            editorEl: el,
            onRender: () => seen.push((editor.getPlayerInfo() || []).length),
        });

        editor.importPlayers([emptyDTO('x'), emptyDTO('y')], ['Stranger A', 'Stranger B']);
        expect(seen.at(-1)).toBe(2);

        editor.renderEditor();
        expect(seen.length).toBeGreaterThanOrEqual(2);
    });

    test('a listener that throws does not break the editor', () => {
        const el = document.createElement('div');
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const editor = new SimEditor({
            editorEl: el,
            onRender: () => {
                throw new Error('boom');
            },
        });

        expect(() => editor.importPlayers([emptyDTO('x')], ['Stranger A'])).not.toThrow();
        expect(el.innerHTML).not.toBe('');
        error.mockRestore();
    });
});

/**
 * Export: the button next to "+ Import" copies a build in the same format
 * Import accepts, so it round-trips. `buildShykaiExportPlayer` itself (and
 * the round trip through `parseShykaiImport`) is exercised in
 * combat-sim-adapter.test.js; this only checks the editor picks the right
 * player(s), copies the right text, and says so on screen.
 */
describe('Export', () => {
    let writeText;

    beforeEach(() => {
        writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    });

    afterEach(() => {
        delete navigator.clipboard;
    });

    test('copies only the active player, in the format buildShykaiExportPlayer produces', async () => {
        const { editor } = editorWithStrangers(); // x, y imported → active is the last one, player2/"Stranger B"
        game.buildExport = (dto) => ({ marker: dto.hrid });

        await editor._exportActivePlayer();

        expect(writeText).toHaveBeenCalledTimes(1);
        expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({ marker: 'player2' });
    });

    test('shows a confirmation naming the player once copied', async () => {
        const { el, editor } = editorWithStrangers();
        await editor._exportActivePlayer();
        expect(el.textContent).toMatch(/Copied Stranger B'?s build/);
    });

    test('Export Party copies every loaded player, keyed by their slot number', async () => {
        const { editor } = editorWithStrangers();
        game.buildExport = (dto, name) => ({ marker: dto.hrid, name });

        await editor._exportParty();

        expect(writeText).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(writeText.mock.calls[0][0]);
        expect(Object.keys(payload).sort()).toEqual(['1', '2']);
        expect(JSON.parse(payload['1'])).toEqual({ marker: 'player1', name: 'Stranger A' });
        expect(JSON.parse(payload['2'])).toEqual({ marker: 'player2', name: 'Stranger B' });
    });

    test('exports the synced build, not a stale _editedDTOs snapshot (a house room built after the panel opened)', async () => {
        const { editor } = editorWithStrangers();
        game.selfDTO.houseRooms = { '/house_rooms/dojo': 2 };
        editor.resetToSelf();
        // The House tab builds Dojo 3 while the panel is open — getEditedDTOs()
        // folds this in (see the "house rooms follow the game" tests); Export
        // must go through the same sync rather than reading `_editedDTOs` raw.
        game.houseRooms = new Map([['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 3 }]]);
        game.buildExport = (dto) => ({ houseRooms: dto.houseRooms });

        await editor._exportActivePlayer();

        expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({ houseRooms: { '/house_rooms/dojo': 3 } });
    });

    test('Export Party also exports the synced build for every loaded player', async () => {
        const { editor } = editorWithStrangers();
        game.selfDTO.houseRooms = { '/house_rooms/dojo': 2 };
        editor.resetToSelf();
        game.houseRooms = new Map([['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 3 }]]);
        game.buildExport = (dto) => ({ houseRooms: dto.houseRooms });

        await editor._exportParty();

        const payload = JSON.parse(writeText.mock.calls[0][0]);
        expect(JSON.parse(payload['1'])).toEqual({ houseRooms: { '/house_rooms/dojo': 3 } });
    });

    test("carries the own character's Labyrinth shop levels, and nobody else's", async () => {
        const { editor } = editorWithStrangers();
        game.buildExport = (dto) => ({ marker: dto.hrid });
        const levels = { labyrinthCombatDamageLevel: 12, labyrinthCastSpeedLevel: 0, labyrinthCriticalRateLevel: 7 };
        game.characterData.characterInfo = { ...levels, labyrinthTorchCap: 200 };

        await editor._exportActivePlayer();
        expect(JSON.parse(writeText.mock.calls[0][0])).not.toHaveProperty('labyrinth');

        editor.resetToSelf();
        await editor._exportActivePlayer();
        await editor._exportParty();
        const own = { labyrinthCombatDamageLevel: 12, labyrinthCriticalRateLevel: 7 };
        expect(JSON.parse(writeText.mock.calls[1][0]).labyrinth).toEqual(own);
        expect(JSON.parse(JSON.parse(writeText.mock.calls[2][0])['1']).labyrinth).toEqual(own);
    });

    test.each([
        ['crates picked', ['/items/expert_tea_crate', '/items/basic_food_crate']],
        ['no crates', []],
    ])('from the Lab it carries the levels and crates its sims run under: %s', async (_label, crates) => {
        const editor = new SimEditor({
            editorEl: document.createElement('div'),
            labMode: true,
            labyrinthSetup: () => ({ levels: { labyrinthCombatDamageLevel: 9 }, crates }),
        });
        await editor.initEditor();
        editor.resetToSelf();
        game.buildExport = () => ({});
        game.characterData.characterInfo = { labyrinthCombatDamageLevel: 12 };

        await editor._exportActivePlayer();

        expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
            labyrinth: { labyrinthCombatDamageLevel: 9 },
            labyrinthCrates: crates,
        });
    });

    test.each([
        [{ levels: { labyrinthCombatDamageLevel: 9 }, crates: [] }, "Running with Pal's crates and shop levels."],
        [{ levels: null, crates: null }, "does not say Pal's crates or shop levels, so yours are used."],
    ])('an import into the Lab takes your place and hands its setup over: %o', async (setup, note) => {
        const onLabyrinthImport = vi.fn();
        const onRender = vi.fn();
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, labMode: true, onLabyrinthImport, onRender });
        await editor.initEditor();
        game.parseImport = () => ({
            players: [emptyDTO('player2'), emptyDTO('player3')],
            names: ['Pal', 'Other'],
            skipped: [],
            notes: [],
            labyrinthSetups: [setup, { levels: null, crates: null }],
        });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-go').click();

        expect(editor.getPlayerInfo().map((p) => p.name)).toEqual(['Pal']);
        expect(editor.getSelfHrid()).toBeNull();
        expect(onLabyrinthImport).toHaveBeenCalledWith(setup);
        expect(el.textContent).toContain(note);
        expect(el.textContent).toContain('Only the first of the 2 pasted builds was loaded.');

        onRender.mockClear();
        el.querySelector('[data-reset-players="self"]').click();
        expect(editor.getSelfHrid()).toBe('player1');
        expect(onRender).toHaveBeenCalled();
        game.parseImport = null;
    });

    test('the Export Party button only appears once more than one player is loaded', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('solo')], ['Solo']);
        expect(el.querySelector('#mwi-csim-export-party-btn')).toBeNull();

        editor.importPlayers([emptyDTO('second')], ['Second']);
        expect(el.querySelector('#mwi-csim-export-party-btn')).toBeTruthy();
    });

    test('falls back to showing the export text when the clipboard write fails', async () => {
        // A denied permission or an insecure context rejects rather than being
        // absent; happy-dom has no working document.execCommand either, so the
        // textarea-copy fallback fails too and the last resort must kick in.
        writeText.mockRejectedValue(new Error('denied'));
        const { el, editor } = editorWithStrangers();

        await editor._exportActivePlayer();

        expect(el.textContent).toContain('Could not copy automatically');
        expect(el.querySelector('textarea[readonly]')).toBeTruthy();
    });
});

/**
 * Replacing one party member via import.
 *
 * "+ Import" used to only ever append a new player. This is the other half:
 * put an imported build into an already-loaded slot, in place, without
 * touching anyone else in the party or moving anyone's tab.
 */
describe('replacing one party member via import', () => {
    function fullParty() {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers(
            [emptyDTO('a'), emptyDTO('b'), emptyDTO('c'), emptyDTO('d'), emptyDTO('e')],
            ['A', 'B', 'C', 'D', 'E']
        );
        return { el, editor };
    }

    test('keeps the slot position and leaves every other loaded player untouched', () => {
        const { editor } = fullParty();
        const hridsBefore = editor._editedPlayerInfo.map((p) => p.hrid);
        const othersBefore = hridsBefore
            .filter((hrid) => hrid !== 'player3')
            .map((hrid) => structuredClone(editor._editedDTOs[hrid]));

        // Same level as everyone else, so the replacement itself introduces no
        // level-gap recompute for this test to have to account for — that is
        // covered on its own in "level-gap debuffs follow the roster" below.
        const ok = editor.replacePlayer('player3', { ...emptyDTO('ignored'), marker: 'new-build' }, 'Replacement', []);

        expect(ok).toBe(true);
        // Same five slots, same order
        expect(editor._editedPlayerInfo.map((p) => p.hrid)).toEqual(hridsBefore);
        expect(editor._editedPlayerInfo.find((p) => p.hrid === 'player3').name).toBe('Replacement');
        expect(editor._editedDTOs.player3.marker).toBe('new-build');
        expect(editor._editedDTOs.player3.hrid).toBe('player3'); // the imported DTO takes the slot's own hrid

        const othersAfter = hridsBefore.filter((hrid) => hrid !== 'player3').map((hrid) => editor._editedDTOs[hrid]);
        expect(othersAfter).toEqual(othersBefore);
    });

    test('replacing yourself clears selfHrid, so the live house/shrine sync stops touching that slot', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.resetToSelf();
        expect(editor.getSelfHrid()).toBe('player1');

        editor.replacePlayer('player1', emptyDTO('ignored'), 'Someone Else');

        expect(editor.getSelfHrid()).toBeNull();
    });

    test('refuses a slot that is not currently loaded', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        expect(editor.replacePlayer('player9', emptyDTO('x'), 'X')).toBe(false);
    });

    test('the import area offers "Replace <name>" for whichever chip is selected', () => {
        const { el } = editorWithStrangers(); // active player is "Stranger B"
        expect(el.textContent).toContain('Replace Stranger B');
    });

    test('clicking Replace puts the pasted build in the active slot only', () => {
        const { el, editor } = editorWithStrangers(); // active: player2 / "Stranger B"
        game.parseImport = () => ({
            players: [{ ...emptyDTO('ignored'), attackLevel: 123 }],
            names: ['Replacement'],
            skipped: [],
        });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-replace').click();

        expect(editor._editedPlayerInfo.map((p) => p.hrid)).toEqual(['player1', 'player2']);
        expect(editor._editedPlayerInfo[1].name).toBe('Replacement');
        expect(editor._editedDTOs.player2.attackLevel).toBe(123);
        expect(editor._editedDTOs.player1.hrid).toBe('player1');
    });

    test('a multi-player paste attributes skipped equipment to the player actually used, not every pasted slot', () => {
        const { el, editor } = editorWithStrangers(); // active: player2
        game.parseImport = () => ({
            // The first non-empty parsed slot was slot 3 (a party export can
            // start anywhere) — result.players[0] carries that as its hrid.
            players: [{ ...emptyDTO('player3'), attackLevel: 55 }],
            names: ['Replacement'],
            skipped: [
                { slot: 3, itemHrid: '/items/used_slot_drop', itemName: 'Used Slot Drop', itemLocationHrid: null },
                { slot: 5, itemHrid: '/items/other_slot_drop', itemName: 'Other Slot Drop', itemLocationHrid: null },
            ],
        });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-replace').click();

        // Only the used slot's own skip is attributed to the replaced player;
        // slot 5's (never used here) must not show up as "not equipped" on
        // a player who never carried it. Tagged with the editor's own hrid
        // (player2, the replaced slot), not the pasted export's slot number.
        expect(editor._importSkipped).toEqual([
            {
                slot: 3,
                itemHrid: '/items/used_slot_drop',
                itemName: 'Used Slot Drop',
                itemLocationHrid: null,
                hrid: 'player2',
            },
        ]);
    });

    test("replacing a slot drops that slot's own prior skipped-equipment note", () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers(
            [emptyDTO('player1'), emptyDTO('player2')],
            ['A', 'B'],
            [{ slot: 1, itemHrid: '/items/old_blade', itemName: 'Old Blade', itemLocationHrid: null }]
        );
        expect(el.textContent).toContain('Old Blade');

        // A clean replacement of player1 (nothing skipped this time) must not
        // still warn about the build it replaced.
        editor.replacePlayer('player1', emptyDTO('ignored'), 'Fresh A', []);

        expect(el.textContent).not.toContain('Old Blade');
        expect(editor._importSkipped.some((entry) => entry.hrid === 'player1')).toBe(false);
    });

    test("replacing one slot leaves another slot's own skipped-equipment note alone", () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers(
            [emptyDTO('player1'), emptyDTO('player2')],
            ['A', 'B'],
            [{ slot: 2, itemHrid: '/items/kept_charm', itemName: 'Kept Charm', itemLocationHrid: null }]
        );

        editor.replacePlayer('player1', emptyDTO('ignored'), 'Fresh A', []);

        expect(el.textContent).toContain('Kept Charm');
        expect(editor._importSkipped.some((entry) => entry.hrid === 'player2')).toBe(true);
    });

    test('clicking "Add as new member" appends instead of replacing', () => {
        const { el, editor } = editorWithStrangers();
        game.parseImport = () => ({ players: [emptyDTO('ignored')], names: ['Newcomer'], skipped: [] });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-go').click();

        expect(editor._editedPlayerInfo.map((p) => p.name)).toEqual(['Stranger A', 'Stranger B', 'Newcomer']);
    });

    describe('Replace party', () => {
        const pasted = (slots, extra = {}) => ({
            players: slots.map((slot) => ({ ...emptyDTO(`player${slot}`), marker: `pasted-${slot}` })),
            names: slots.map((slot) => `Pasted ${slot}`),
            skipped: [],
            ...extra,
        });
        const clickReplaceParty = (el, text = 'whatever') => {
            el.querySelector('#mwi-csim-import-text').value = text;
            el.querySelector('#mwi-csim-import-replace-party').click();
        };

        test('3 loaded, 5 pasted: five players in pasted order with their names and no old state', () => {
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            editor.importPlayers(
                [emptyDTO('a'), emptyDTO('b'), emptyDTO('c')],
                ['Old A', 'Old B', 'Old C'],
                [{ slot: 2, itemHrid: '/items/old_gear', itemName: 'Old Gear', itemLocationHrid: null }]
            );
            editor._selfHrid = 'player1';
            bridge.snapshots = [{ name: 'Bruteforce', actionTypeHrid: '/action_types/combat' }];
            editor._activeEditPlayer = 'player3';
            editor.applyLoadoutByName('Bruteforce');
            editor._profileStatus = [{ hrid: 'player2', name: 'Old B', found: true }];
            editor._missingMembers = ['Ghost'];
            editor._missingMemberIds = ['9'];
            editor._partyKeyAtLoad = 'me,9';
            editor._externalNote = 'old note';
            editor._loadoutFetchNote = 'old fetch';
            const tokenBefore = editor._scenarioToken;
            game.parseImport = () => pasted([1, 2, 3, 4, 5]);

            clickReplaceParty(el);

            expect(editor._editedPlayerInfo).toEqual([
                { hrid: 'player1', name: 'Pasted 1' },
                { hrid: 'player2', name: 'Pasted 2' },
                { hrid: 'player3', name: 'Pasted 3' },
                { hrid: 'player4', name: 'Pasted 4' },
                { hrid: 'player5', name: 'Pasted 5' },
            ]);
            expect(Object.keys(editor._editedDTOs)).toEqual(['player1', 'player2', 'player3', 'player4', 'player5']);
            expect(editor._editedDTOs.player4.marker).toBe('pasted-4');
            expect(Object.keys(editor._originalDTOs)).toEqual(Object.keys(editor._editedDTOs));
            expect(editor._originalDTOs.player1.marker).toBe('pasted-1');
            expect(editor._activeEditPlayer).toBe('player1');
            expect(editor.getSelfHrid()).toBeNull();
            expect(editor._importSkipped).toEqual([]);
            expect(editor._profileStatus).toEqual([]);
            expect(editor._missingMembers).toEqual([]);
            expect(editor._missingMemberIds).toEqual([]);
            expect(editor._partyKeyAtLoad).toBeNull();
            expect(editor._externalNote).toBe('');
            expect(editor._loadoutFetchNote).toBe('');
            expect(editor._loadoutAppliedNames).toBeNull();
            expect(editor._loadoutBaselineDTOs).toBeNull();
            expect(editor.getLoadoutNameFor('player3')).toBe('');
            expect(editor.getSelectedLoadoutName()).toBe('');
            expect(editor._scenarioToken).toBeGreaterThan(tokenBefore);
            expect(el.textContent).not.toContain('Old Gear');
            expect(el.textContent).not.toContain('Old A');
        });

        test('a paste whose slots start at 2 lands on player1.. and routes skipped items to the right player', () => {
            const { el, editor } = editorWithStrangers();
            game.parseImport = () =>
                pasted([2, 4], {
                    skipped: [
                        { slot: 2, itemHrid: '/items/two', itemName: 'Two Blade', itemLocationHrid: null },
                        { slot: 4, itemHrid: '/items/four', itemName: 'Four Charm', itemLocationHrid: null },
                        { slot: 5, itemHrid: '/items/five', itemName: 'Five Ring', itemLocationHrid: null },
                    ],
                });

            clickReplaceParty(el);

            expect(editor._editedPlayerInfo.map((p) => [p.hrid, p.name])).toEqual([
                ['player1', 'Pasted 2'],
                ['player2', 'Pasted 4'],
            ]);
            expect(editor._importSkipped.map((e) => [e.itemName, e.hrid])).toEqual([
                ['Two Blade', 'player1'],
                ['Four Charm', 'player2'],
            ]);
        });

        test('a paste with one player replaces the whole party with that one player', () => {
            const { el, editor } = editorWithStrangers();
            editor._activeEditPlayer = 'player2';
            game.parseImport = () => pasted([1]);

            clickReplaceParty(el);

            expect(editor._editedPlayerInfo).toEqual([{ hrid: 'player1', name: 'Pasted 1' }]);
            expect(Object.keys(editor._editedDTOs)).toEqual(['player1']);
            expect(editor._activeEditPlayer).toBe('player1');
        });

        test('an invalid or empty paste shows the error and changes nothing', () => {
            const { el, editor } = editorWithStrangers();
            const before = structuredClone(editor._editedPlayerInfo);
            const token = editor._scenarioToken;

            clickReplaceParty(el, '');
            expect(el.querySelector('#mwi-csim-import-error').textContent).toContain('Paste export data first');

            game.parseImport = () => null;
            clickReplaceParty(el, 'garbage');
            expect(el.querySelector('#mwi-csim-import-error').textContent).toContain('Invalid format');

            game.parseImport = () => ({ players: [], names: [], skipped: [] });
            clickReplaceParty(el, '{}');
            expect(el.querySelector('#mwi-csim-import-error').textContent).toContain('Invalid format');

            expect(editor._editedPlayerInfo).toEqual(before);
            expect(editor._scenarioToken).toBe(token);
        });
    });

    test('a 6th member is refused, not silently dropped, once the party is full', () => {
        const { el, editor } = fullParty();

        const importGo = el.querySelector('#mwi-csim-import-go');
        expect(importGo.disabled).toBe(true);
        expect(importGo.getAttribute('title')).toContain('replace one instead');

        game.parseImport = () => ({ players: [emptyDTO('f')], names: ['F'], skipped: [] });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        importGo.click();

        expect(editor._editedPlayerInfo.length).toBe(5);
    });

    test('the in-handler cap check also refuses an import that would push the party over 5', () => {
        // Belt and suspenders on the button's own disabled state: an import
        // bringing more than one player at once (a multi-slot paste) must be
        // capped even from a party that had room for fewer than it delivers.
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('a'), emptyDTO('b'), emptyDTO('c')], ['A', 'B', 'C']);
        game.parseImport = () => ({
            players: [emptyDTO('d'), emptyDTO('e'), emptyDTO('f')],
            names: ['D', 'E', 'F'],
            skipped: [],
        });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector('#mwi-csim-import-go').click();

        expect(editor._editedPlayerInfo.length).toBe(3);
        expect(el.querySelector('#mwi-csim-import-error').textContent).toContain('replace a member instead');
    });
});

/**
 * Level-gap debuffs follow the roster.
 *
 * The debuff is measured against whoever in the party is highest level, so
 * replacing, adding or removing a player can move who that is — and every
 * other member's `debuffOnLevelGap`, computed for the *old* roster, must not
 * survive the change unchanged. This is also the fix for "Export Party →
 * Import drops every penalty": the export carries no `debuffOnLevelGap` at
 * all (parseShykaiImport always inits it to 0), and importPlayers recomputes
 * it fresh from the actually-imported roster's own levels rather than
 * carrying a stale — or, on straight import, entirely absent — value.
 */
describe('level-gap debuffs follow the roster', () => {
    const highLevelDTO = (hrid) => ({ ...emptyDTO(hrid), attackLevel: 100, meleeLevel: 100 });

    test('importing a party recomputes every member — the "Export Party → Import" round trip', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });

        // As a fresh import always arrives: parseShykaiImport never carries
        // debuffOnLevelGap, so every DTO starts at 0 regardless of what the
        // export (if any) said.
        editor.importPlayers(
            [
                { ...emptyDTO('low'), debuffOnLevelGap: 0 },
                { ...highLevelDTO('high'), debuffOnLevelGap: 0 },
            ],
            ['Low', 'High']
        );

        const low = editor._editedDTOs.player1;
        const high = editor._editedDTOs.player2;
        expect(low.debuffOnLevelGap).toBeLessThan(0);
        expect(high.debuffOnLevelGap).toBe(0);
    });

    test('replacing a player with a much higher level one recomputes the rest of the party', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('a'), emptyDTO('b')], ['A', 'B']);
        expect(editor._editedDTOs.player1.debuffOnLevelGap).toBe(0); // equal levels: no gap yet

        editor.replacePlayer('player2', highLevelDTO('ignored'), 'Replacement');

        // player1 is now far below the replacement — the penalty must show
        // up on the untouched player, not just the one that was replaced.
        expect(editor._editedDTOs.player1.debuffOnLevelGap).toBeLessThan(0);
    });

    test('removing the highest-level player lifts the penalty off whoever remains', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers([emptyDTO('low'), highLevelDTO('high')], ['Low', 'High']);
        expect(editor._editedDTOs.player1.debuffOnLevelGap).toBeLessThan(0);

        el.querySelector('[data-remove-player="player2"]').click();

        expect(editor._editedDTOs.player1.debuffOnLevelGap).toBe(0);
    });
});

/**
 * Export, Export Party and the "Replace <name>" import option are all
 * backed by parseShykaiImport / buildShykaiExportPlayer, which only round
 * trips combat fields. The skilling editor's own player carries skilling
 * skill levels, token upgrades and community buff levels that format has no
 * room for — offering any of the three there would silently drop them.
 */
describe('Export/Replace are combat-only and hidden in skillingMode', () => {
    test('the skilling editor offers no Export, Export Party or Replace, but still offers Import', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, skillingMode: true });
        editor.resetToSelf();

        expect(el.querySelector('#mwi-csim-export-btn')).toBeNull();
        expect(el.querySelector('#mwi-csim-export-party-btn')).toBeNull();
        expect(el.querySelector('#mwi-csim-import-replace')).toBeNull();
        expect(el.querySelector('#mwi-csim-import-btn')).toBeTruthy();
    });

    test('an ordinary combat editor still offers all three', () => {
        const { el } = editorWithStrangers();

        expect(el.querySelector('#mwi-csim-export-btn')).toBeTruthy();
        expect(el.querySelector('#mwi-csim-export-party-btn')).toBeTruthy();
        expect(el.querySelector('#mwi-csim-import-replace')).toBeTruthy();
    });
});

/**
 * Every hrid this editor hands out must stay inside the 1-5 range Export
 * Party and parseShykaiImport agree on — the parser's own multi-slot loop
 * only ever reads keys "1" through "5", so a player landed on "6" (removing
 * a lower slot, then adding one, used to always continue from max+1) was
 * exported under a key re-import silently ignores, dropping that player.
 */
describe('imported players fill vacant slots, never past 5', () => {
    test('removing a lower slot then adding a member reuses the vacant slot, not max+1', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers(
            [emptyDTO('a'), emptyDTO('b'), emptyDTO('c'), emptyDTO('d'), emptyDTO('e')],
            ['A', 'B', 'C', 'D', 'E']
        );
        el.querySelector('[data-remove-player="player1"]').click();
        expect(editor._editedPlayerInfo.map((p) => p.hrid)).toEqual(['player2', 'player3', 'player4', 'player5']);

        editor.importPlayers([emptyDTO('ignored')], ['Newcomer']);

        // Lands on the vacant player1, not player6
        expect(editor._editedPlayerInfo.map((p) => p.hrid)).toEqual([
            'player2',
            'player3',
            'player4',
            'player5',
            'player1',
        ]);
        expect(editor._editedDTOs.player1.hrid).toBe('player1');
        expect(editor._editedDTOs.player6).toBeUndefined();
    });

    test('a removed player’s notes do not resurface on a newcomer that reuses their slot', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        // Real parseShykaiImport output names each DTO player<slot> before
        // importPlayers reassigns it — matched here so the skipped entry's
        // slot number tags the right hrid, the same as production.
        editor.importPlayers(
            [emptyDTO('player1'), emptyDTO('player2')],
            ['A', 'B'],
            [{ slot: 1, itemHrid: '/items/old_gear', itemName: 'Old Gear', itemLocationHrid: null }]
        );
        expect(el.textContent).toContain('Old Gear');

        el.querySelector('[data-remove-player="player1"]').click();
        editor.importPlayers([emptyDTO('ignored')], ['Newcomer']); // reuses player1

        expect(editor._editedPlayerInfo.find((p) => p.hrid === 'player1').name).toBe('Newcomer');
        expect(el.textContent).not.toContain('Old Gear');
    });

    test('Export Party writes compacted 1..N keys even after a remove-then-add', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers(
            [emptyDTO('a'), emptyDTO('b'), emptyDTO('c'), emptyDTO('d'), emptyDTO('e')],
            ['A', 'B', 'C', 'D', 'E']
        );
        el.querySelector('[data-remove-player="player1"]').click();
        editor.importPlayers([emptyDTO('ignored')], ['Newcomer']);
        game.buildExport = (dto, name) => ({ name });

        await editor._exportParty();

        const payload = JSON.parse(writeText.mock.calls[0][0]);
        expect(Object.keys(payload).sort()).toEqual(['1', '2', '3', '4', '5']);
        delete navigator.clipboard;
    });
});

describe('applying optimizer trigger values', () => {
    const TARGET = '/combat_trigger_dependencies/targeted_enemy';
    const HP = '/combat_trigger_conditions/current_hp';
    const GTE = '/combat_trigger_comparators/greater_than_equal';
    const FIREBALL = '/abilities/fireball';
    const defaults = [{ dependencyHrid: TARGET, conditionHrid: HP, comparatorHrid: GTE, value: 1 }];

    const change = (to, extra = {}) => ({
        playerHrid: 'player1',
        slotType: 'abilities',
        itemHrid: FIREBALL,
        rowIndex: 0,
        dependencyHrid: TARGET,
        conditionHrid: HP,
        comparatorHrid: GTE,
        from: 1,
        to,
        ...extra,
    });

    function editorWithFireball(triggers) {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        const dto = emptyDTO('x');
        dto.abilities[1] = { hrid: FIREBALL, level: 10, triggers };
        editor.importPlayers([dto], ['Milkman']);
        vi.spyOn(editor, '_getDefaultTriggers').mockReturnValue(defaults);
        return editor;
    }

    const slotOf = (editor) => editor.getEditedDTOs().player1.abilities[1];

    test('a default-following slot gets a custom list holding the new value', () => {
        const editor = editorWithFireball(null);
        const out = editor.applyTriggerValueChanges([change(600)]);
        expect(out).toEqual({ applied: 1, skipped: [] });
        expect(slotOf(editor).triggers).toEqual([
            { dependencyHrid: TARGET, conditionHrid: HP, comparatorHrid: GTE, value: 600 },
        ]);
    });

    test('a value that lands back on the game default stores null', () => {
        const editor = editorWithFireball([{ ...defaults[0], value: 600 }]);
        expect(editor.applyTriggerValueChanges([change(1, { from: 600 })]).applied).toBe(1);
        expect(slotOf(editor).triggers).toBeNull();
    });

    test('a row that is no longer the one measured is skipped, not overwritten', () => {
        const editor = editorWithFireball([
            {
                dependencyHrid: TARGET,
                conditionHrid: '/combat_trigger_conditions/missing_hp',
                comparatorHrid: GTE,
                value: 5,
            },
        ]);
        const out = editor.applyTriggerValueChanges([change(600)]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toMatch(/changed since/);
        expect(slotOf(editor).triggers[0].value).toBe(5);
    });

    test('a row whose value is no longer what the analysis started from is skipped', () => {
        const editor = editorWithFireball([{ ...defaults[0], value: 900 }]);
        const out = editor.applyTriggerValueChanges([change(600)]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toBe('changed since analysis');
        expect(slotOf(editor).triggers[0].value).toBe(900);
    });

    test('a player whose build was replaced since the analysis is skipped', () => {
        const editor = editorWithFireball(null);
        const analyzed = editor.getEditedDTOs().player1;
        const fresh = emptyDTO('x');
        fresh.abilities[1] = { hrid: FIREBALL, level: 10, triggers: null };
        editor.replacePlayer('player1', fresh, 'Someone else');
        const out = editor.applyTriggerValueChanges([change(600, { dtoRef: analyzed })]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toBe('changed since analysis');
        expect(slotOf(editor).triggers).toBeNull();
        // the same edit against the build it was measured on goes through
        expect(editor.applyTriggerValueChanges([change(600, { dtoRef: fresh })]).applied).toBe(1);
    });

    test('an ability that is no longer equipped is skipped', () => {
        const editor = editorWithFireball(null);
        const out = editor.applyTriggerValueChanges([change(600, { itemHrid: '/abilities/other' })]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toMatch(/not equipped/);
    });

    test('a list past the editor four-row limit is refused', () => {
        const row = { ...defaults[0], value: 5 };
        const editor = editorWithFireball([row, row, row, row, row]);
        const out = editor.applyTriggerValueChanges([change(600)]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toMatch(/too many/);
    });

    test('several edits to one slot land together', () => {
        const second = {
            dependencyHrid: '/combat_trigger_dependencies/all_enemies',
            conditionHrid: '/combat_trigger_conditions/lowest_hp_percentage',
            comparatorHrid: '/combat_trigger_comparators/less_than_equal',
            value: 50,
        };
        const editor = editorWithFireball([{ ...defaults[0], value: 3 }, second]);
        const out = editor.applyTriggerValueChanges([
            change(700, { from: 3 }),
            change(30, {
                from: 50,
                rowIndex: 1,
                dependencyHrid: second.dependencyHrid,
                conditionHrid: second.conditionHrid,
                comparatorHrid: second.comparatorHrid,
            }),
        ]);
        expect(out.applied).toBe(2);
        expect(slotOf(editor).triggers.map((t) => t.value)).toEqual([700, 30]);
    });
});

describe('applying condition search rows', () => {
    const TARGET = '/combat_trigger_dependencies/targeted_enemy';
    const SELF = '/combat_trigger_dependencies/self';
    const HP = '/combat_trigger_conditions/current_hp';
    const MISSING = '/combat_trigger_conditions/missing_hp';
    const GTE = '/combat_trigger_comparators/greater_than_equal';
    const LTE = '/combat_trigger_comparators/less_than_equal';
    const FIREBALL = '/abilities/fireball';
    const defaults = [{ dependencyHrid: TARGET, conditionHrid: HP, comparatorHrid: GTE, value: 1 }];
    const missing = { dependencyHrid: SELF, conditionHrid: MISSING, comparatorHrid: GTE, value: 300 };
    const second = { dependencyHrid: TARGET, conditionHrid: HP, comparatorHrid: LTE, value: 5000 };

    function editorWithFireball(triggers) {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        const dto = emptyDTO('x');
        dto.abilities[1] = { hrid: FIREBALL, level: 10, triggers };
        editor.importPlayers([dto], ['Milkman']);
        vi.spyOn(editor, '_getDefaultTriggers').mockReturnValue(defaults);
        return editor;
    }
    const slotOf = (editor) => editor.getEditedDTOs().player1.abilities[1];
    const change = (over = {}) => ({
        playerHrid: 'player1',
        slotType: 'abilities',
        slotIndex: 1,
        itemHrid: FIREBALL,
        fromRows: defaults,
        toRows: [missing],
        ...over,
    });

    test('writes the rows the search simulated, in its order, to the slot that was searched', () => {
        const editor = editorWithFireball(null);
        const out = editor.applyTriggerRowChanges([change({ toRows: [missing, second] })]);
        expect(out.applied).toBe(1);
        expect(out.skipped).toEqual([]);
        expect(slotOf(editor).triggers).toEqual([missing, second]);
    });

    test('applying the same result twice writes once and reports it as already applied', () => {
        const editor = editorWithFireball(null);
        editor.applyTriggerRowChanges([change()]);
        const again = editor.applyTriggerRowChanges([change()]);
        expect(again.applied).toBe(0);
        expect(again.skipped[0].reason).toBe('already applied');
        expect(slotOf(editor).triggers).toEqual([missing]);
    });

    test('a slot whose rows moved on since the search is refused untouched', () => {
        const editor = editorWithFireball([{ ...defaults[0], value: 900 }]);
        const out = editor.applyTriggerRowChanges([change()]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toBe('changed since analysis');
        expect(slotOf(editor).triggers[0].value).toBe(900);
    });

    test('rows that would not fit the editor four-row limit are refused', () => {
        const editor = editorWithFireball(defaults);
        const five = [missing, missing, missing, missing, missing];
        const out = editor.applyTriggerRowChanges([change({ toRows: five })]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toMatch(/too many/);
        const full = editorWithFireball([
            defaults[0],
            missing,
            second,
            { ...second, value: 9 },
            { ...second, value: 8 },
        ]);
        expect(full.applyTriggerRowChanges([change()]).skipped[0].reason).toMatch(/too many/);
    });

    test('an ability no longer in that slot is refused, even when another item holds the slot', () => {
        const editor = editorWithFireball(null);
        const out = editor.applyTriggerRowChanges([change({ itemHrid: '/abilities/other' })]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toMatch(/not equipped/);
        expect(editor.applyTriggerRowChanges([change({ slotIndex: 3 })]).skipped[0].reason).toMatch(/not equipped/);
    });

    test('a player whose build was replaced since the search is refused', () => {
        const editor = editorWithFireball(null);
        const analyzed = editor.getEditedDTOs().player1;
        const fresh = emptyDTO('x');
        fresh.abilities[1] = { hrid: FIREBALL, level: 10, triggers: null };
        editor.replacePlayer('player1', fresh, 'Someone else');
        const out = editor.applyTriggerRowChanges([change({ dtoRef: analyzed })]);
        expect(out.applied).toBe(0);
        expect(out.skipped[0].reason).toBe('changed since analysis');
        expect(slotOf(editor).triggers).toBeNull();
    });

    test('rows equal to the game defaults store null so the slot keeps following them', () => {
        const editor = editorWithFireball([missing]);
        editor.applyTriggerRowChanges([change({ fromRows: [missing], toRows: defaults })]);
        expect(slotOf(editor).triggers).toBeNull();
    });
});

describe('loadParty (the Party Finder hands a whole party over)', () => {
    test('replaces the scenario: you are player1, teammates follow, each a copy', () => {
        const { editor } = editorWithStrangers();
        const me = { ...emptyDTO('player4'), magicLevel: 90 };
        const mate = { ...emptyDTO('player9'), magicLevel: 120 };
        editor.loadParty([me, mate], ['Milkman', 'Bob'], { selfIsLive: true });

        expect(editor.getPlayerInfo()).toEqual([
            { hrid: 'player1', name: 'Milkman' },
            { hrid: 'player2', name: 'Bob' },
        ]);
        expect(editor.getSelfHrid()).toBe('player1');
        expect(editor.getActiveEditPlayer()).toBe('player1');
        const dtos = editor.getEditedDTOs();
        expect(dtos.player2.magicLevel).toBe(120);
        // Copies: the caller's objects are not adopted
        expect(mate.hrid).toBe('player9');
        dtos.player2.magicLevel = 1;
        expect(mate.magicLevel).toBe(120);
    });

    test('the live self keeps the house rooms and shrines it was simmed with, hand edits included', () => {
        const FORCE = '/guild_buffs/force_combat';
        guild.detailMap = { [FORCE]: { hrid: FORCE, isCombat: true, sortIndex: 1 } };
        guild.levels = { [FORCE]: 3 };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        game.selfDTO.houseRooms = { '/house_rooms/dojo': 2, '/house_rooms/garden': 8 };
        game.selfDTO.guildShrineLevels = { [FORCE]: 3 };
        game.houseRooms = new Map([
            ['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 2 }],
            ['/house_rooms/garden', { houseRoomHrid: '/house_rooms/garden', level: 8 }],
        ]);
        editor.resetToSelf();
        // "What would Dojo 5 and Force 9 buy me?" — the build the Party tab sims as "you"
        const me = editor.getEditedDTOs().player1;
        me.houseRooms['/house_rooms/dojo'] = 5;
        me.guildShrineLevels[FORCE] = 9;
        const simmed = structuredClone(me);
        const mate = { ...emptyDTO('player2'), houseRooms: { '/house_rooms/dojo': 7 } };

        editor.loadParty([simmed, mate], ['Milkman', 'Bob'], { selfIsLive: true });

        // The game has not moved; the loaded party is the one the finder simmed
        const dtos = editor.getEditedDTOs();
        expect(dtos.player1.houseRooms['/house_rooms/dojo']).toBe(5);
        expect(dtos.player1.guildShrineLevels[FORCE]).toBe(9);
        expect(dtos.player2.houseRooms['/house_rooms/dojo']).toBe(7);
        // An untouched room still follows the game
        game.houseRooms.set('/house_rooms/garden', { houseRoomHrid: '/house_rooms/garden', level: 9 });
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/garden']).toBe(9);
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(5);
    });

    test('the baseline is the game, not an outgoing original a hand edit held back', () => {
        const FORCE = '/guild_buffs/force_combat';
        guild.detailMap = { [FORCE]: { hrid: FORCE, isCombat: true, sortIndex: 1 } };
        guild.levels = { [FORCE]: 3 };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        game.selfDTO.houseRooms = { '/house_rooms/dojo': 2 };
        game.selfDTO.guildShrineLevels = { [FORCE]: 3 };
        game.houseRooms = new Map([['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 2 }]]);
        editor.resetToSelf();
        // Hand-edited to 5 and 9, so the sync stops moving the outgoing original for them
        editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo'] = 5;
        editor.getEditedDTOs().player1.guildShrineLevels[FORCE] = 9;
        // The real room and shrine are upgraded meanwhile
        game.houseRooms.set('/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 3 });
        guild.levels = { [FORCE]: 4 };
        editor.getEditedDTOs();

        // "My current build": the live levels, loaded as player1
        const current = {
            ...emptyDTO('player1'),
            houseRooms: { '/house_rooms/dojo': 3 },
            guildShrineLevels: { [FORCE]: 4 },
            guildCombatBuffs: [{ from: FORCE, level: 4 }],
        };
        editor.loadParty([current], ['Milkman'], { selfIsLive: true });
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(3);

        // Unedited, so it follows the next upgrade
        game.houseRooms.set('/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 4 });
        guild.levels = { [FORCE]: 5 };
        const after = editor.getEditedDTOs().player1;
        expect(after.houseRooms['/house_rooms/dojo']).toBe(4);
        expect(after.guildShrineLevels[FORCE]).toBe(5);
        expect(after.guildCombatBuffs).toContainEqual({ from: FORCE, level: 5 });

        // A what-if loaded the same way stays put
        editor.loadParty(
            [{ ...current, houseRooms: { '/house_rooms/dojo': 7 }, guildShrineLevels: { [FORCE]: 9 } }],
            ['Milkman'],
            { selfIsLive: true }
        );
        game.houseRooms.set('/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 5 });
        guild.levels = { [FORCE]: 6 };
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(7);
        expect(editor.getEditedDTOs().player1.guildShrineLevels[FORCE]).toBe(9);
    });

    test('a self that is not the live character is not synced from the game', () => {
        const { editor } = editorWithStrangers();
        const imported = emptyDTO('player1');
        imported.houseRooms = { '/house_rooms/dojo': 5 };
        editor.loadParty([imported], ['Imported me'], { selfIsLive: false });
        game.houseRooms = new Map([['/house_rooms/dojo', { houseRoomHrid: '/house_rooms/dojo', level: 2 }]]);
        expect(editor.getSelfHrid()).toBeNull();
        expect(editor.getEditedDTOs().player1.houseRooms['/house_rooms/dojo']).toBe(5);
    });
});

describe('the self row follows the game', () => {
    const AURA = '/abilities/fierce_aura';
    const BERSERK = '/abilities/berserk';
    const PUNCTURE = '/abilities/puncture';
    const SWORD = '/items/rippling_trident';
    const OTHER_SWORD = '/items/blooming_trident';
    const HEAD = '/items/crimson_helmet';
    const MAIN = '/equipment_types/two_hand';
    const HEAD_SLOT = '/equipment_types/head';

    const ability = (hrid, level) => ({ hrid, level, triggers: null });
    const learned = (levels) => Object.entries(levels).map(([abilityHrid, level]) => ({ abilityHrid, level }));
    const skill = (name, level) => ({ skillHrid: `/skills/${name}`, level });

    /** Self wears the aura and Berserk at the levels the game said when the editor opened */
    const withSelf = ({ abilities, equipment } = {}) => {
        game.itemDetailMap = {
            [SWORD]: { equipmentDetail: { type: MAIN } },
            [OTHER_SWORD]: { equipmentDetail: { type: MAIN } },
            [HEAD]: { equipmentDetail: { type: HEAD_SLOT } },
        };
        game.allPlayers.players[0] = {
            ...emptyDTO('player1'),
            attackLevel: 90,
            abilities: abilities || [ability(AURA, 43), ability(BERSERK, 66), null, null, null],
            equipment: equipment || {
                [MAIN]: { hrid: SWORD, enhancementLevel: 8 },
                [HEAD_SLOT]: { hrid: HEAD, enhancementLevel: 5 },
            },
        };
        game.allPlayers.players[1] = {
            ...emptyDTO('player2'),
            attackLevel: 70,
            abilities: [ability(AURA, 20), ability(BERSERK, 30), null, null, null],
            equipment: { [MAIN]: { hrid: SWORD, enhancementLevel: 1 } },
        };
    };

    const openEditor = async () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        return { el, editor };
    };

    const self = (editor) => editor.getEditedDTOs().player1;
    const levels = (dto) => dto.abilities.map((slot) => slot?.level ?? null);

    describe('ability levels', () => {
        test('a level gained after the panel opened is read on the next opening, with no "(edited)"', async () => {
            withSelf();
            const { editor } = await openEditor();

            game.learnedAbilities = learned({ [AURA]: 45, [BERSERK]: 70 });
            expect(editor.refreshFromGame()).toBe(true);

            expect(levels(self(editor))).toEqual([45, 70, null, null, null]);
            expect(editor.getOriginalDTO('player1').abilities[1].level).toBe(70);
            expect(editor.generateSimLabel()).toBe('Current Gear');
        });

        test('a level typed by hand is theirs; the untouched slot still follows', async () => {
            withSelf();
            const { editor } = await openEditor();
            self(editor).abilities[1].level = 80; // "what would Berserk 80 do?"

            game.learnedAbilities = learned({ [AURA]: 45, [BERSERK]: 70 });
            editor.refreshFromGame();

            expect(levels(self(editor))).toEqual([45, 80, null, null, null]);
            expect(editor.generateSimLabel()).toContain('Lv 66→80');
        });

        test('an ability swapped by hand keeps the level it was given', async () => {
            withSelf();
            const { editor } = await openEditor();
            self(editor).abilities[1] = ability(PUNCTURE, 50);

            game.learnedAbilities = learned({ [AURA]: 43, [BERSERK]: 70, [PUNCTURE]: 12 });
            editor.getEditedDTOs();

            expect(self(editor).abilities[1]).toMatchObject({ hrid: PUNCTURE, level: 50 });
        });

        test('the same ability in two slots: both follow, or only the untouched one', async () => {
            withSelf({ abilities: [null, ability(BERSERK, 66), ability(BERSERK, 66), null, null] });
            const { editor } = await openEditor();

            game.learnedAbilities = learned({ [BERSERK]: 70 });
            editor.getEditedDTOs();
            expect(levels(self(editor))).toEqual([null, 70, 70, null, null]);

            self(editor).abilities[2].level = 99;
            game.learnedAbilities = learned({ [BERSERK]: 72 });
            editor.getEditedDTOs();
            expect(levels(self(editor))).toEqual([null, 72, 99, null, null]);
        });

        test('an ability the game reports no level for is left as it is', async () => {
            withSelf();
            const { editor } = await openEditor();

            game.learnedAbilities = [{ abilityHrid: AURA, level: 45 }, { abilityHrid: BERSERK }];
            editor.getEditedDTOs();

            expect(levels(self(editor))).toEqual([45, 66, null, null, null]);
        });

        test('a loadout wearing other abilities follows by ability, level-1 fallback included', async () => {
            withSelf();
            bridge.snapshots = [{ name: 'Swap', actionTypeHrid: '/action_types/combat' }];
            // The real apply reads levels off the learned list, and falls back
            // to 1 for one it does not know yet
            bridge.mutate = (dto) => {
                dto.abilities = [ability(AURA, 43), ability(PUNCTURE, 1), null, null, null];
            };
            const { editor } = await openEditor();
            expect(editor.applyLoadoutByName('Swap')).toBe(true);
            expect(editor.generateSimLabel()).toBe('Swap');

            game.learnedAbilities = learned({ [AURA]: 45, [BERSERK]: 70, [PUNCTURE]: 12 });
            expect(editor.refreshFromGame()).toBe(true);

            expect(levels(self(editor))).toEqual([45, 12, null, null, null]);
            expect(editor.generateSimLabel()).toBe('Swap');
            // Current Gear, restored from underneath, is fresh too
            expect(levels(editor.getOriginalDTO('player1'))).toEqual([45, 70, null, null, null]);
        });

        test('a hand edit made on a worn loadout survives', async () => {
            withSelf();
            bridge.snapshots = [{ name: 'Swap', actionTypeHrid: '/action_types/combat' }];
            bridge.mutate = (dto) => {
                dto.abilities = [ability(AURA, 43), ability(PUNCTURE, 10), null, null, null];
            };
            const { editor } = await openEditor();
            editor.applyLoadoutByName('Swap');
            self(editor).abilities[1].level = 30;

            game.learnedAbilities = learned({ [AURA]: 45, [PUNCTURE]: 12 });
            editor.refreshFromGame();

            expect(levels(self(editor))).toEqual([45, 30, null, null, null]);
        });
    });

    describe('skill levels', () => {
        test('a level gained flows in, a hand-typed one stays, and the label stays clean', async () => {
            withSelf();
            const { editor } = await openEditor();
            self(editor).defenseLevel = 120;

            game.skills = [skill('attack', 92), skill('defense', 95), skill('stamina', 1)];
            expect(editor.refreshFromGame()).toBe(true);

            expect(self(editor).attackLevel).toBe(92);
            expect(self(editor).defenseLevel).toBe(120);
            expect(editor.generateSimLabel()).toBe('Defense 1→120');
        });

        test('only levels the DTO carries are written', async () => {
            withSelf();
            const { editor } = await openEditor();

            game.skills = [skill('woodcutting', 50), skill('attack', 90)];
            expect(editor.refreshFromGame()).toBe(false);
            expect(self(editor).woodcuttingLevel).toBeUndefined();
        });

        test('a self level-up recomputes the level-gap debuff of the rest of the party', async () => {
            withSelf();
            game.allPlayers.players[0].attackLevel = 1;
            game.allPlayers.players[1].attackLevel = 1;
            const { editor } = await openEditor();
            expect(editor.getEditedDTOs().player2.debuffOnLevelGap ?? 0).toBe(0);

            game.skills = [skill('attack', 100), skill('melee', 100)];
            editor.getEditedDTOs();

            expect(editor.getEditedDTOs().player2.debuffOnLevelGap).toBeLessThan(0);
            // The partner's own levels are not theirs to follow
            expect(editor.getEditedDTOs().player2.attackLevel).toBe(1);
        });
    });

    describe('worn enhancement levels', () => {
        const wear = (pieces) => {
            game.equipment = pieces.map(([location, itemHrid, enhancementLevel]) => [
                location,
                { itemLocationHrid: location, itemHrid, enhancementLevel },
            ]);
        };

        test('the same item worn at a new level follows; a hand edit stays', async () => {
            withSelf();
            const { editor } = await openEditor();
            self(editor).equipment[HEAD_SLOT].enhancementLevel = 10;

            wear([
                ['/item_locations/two_hand', SWORD, 9],
                ['/item_locations/head', HEAD, 6],
            ]);
            expect(editor.refreshFromGame()).toBe(true);

            expect(self(editor).equipment[MAIN].enhancementLevel).toBe(9);
            expect(self(editor).equipment[HEAD_SLOT].enhancementLevel).toBe(10);
            expect(editor.generateSimLabel()).toBe('Head +5→+10');
        });

        test('a different item worn in the slot is not followed', async () => {
            withSelf();
            const { editor } = await openEditor();

            wear([['/item_locations/two_hand', OTHER_SWORD, 12]]);
            expect(editor.refreshFromGame()).toBe(false);

            expect(self(editor).equipment[MAIN]).toEqual({ hrid: SWORD, enhancementLevel: 8 });
        });

        test("a worn loadout's gear is the loadout's; current gear underneath is kept fresh", async () => {
            withSelf();
            bridge.snapshots = [{ name: 'Best', actionTypeHrid: '/action_types/combat' }];
            bridge.mutate = (dto) => {
                dto.equipment = { [MAIN]: { hrid: SWORD, enhancementLevel: 14 } };
            };
            const { editor } = await openEditor();
            editor.applyLoadoutByName('Best');

            wear([['/item_locations/two_hand', SWORD, 9]]);
            expect(editor.refreshFromGame()).toBe(false);

            expect(self(editor).equipment[MAIN].enhancementLevel).toBe(14);
            expect(editor.getOriginalDTO('player1').equipment[MAIN].enhancementLevel).toBe(9);
            expect(editor.generateSimLabel()).toBe('Best');
        });
    });

    describe('every way it can end', () => {
        test('nothing to sync: live equals the editor, no redraw', async () => {
            withSelf();
            const { editor } = await openEditor();

            game.learnedAbilities = learned({ [AURA]: 43, [BERSERK]: 66 });
            game.skills = [skill('attack', 90)];
            game.equipment = [['/item_locations/two_hand', { itemHrid: SWORD, enhancementLevel: 8 }]];

            expect(editor.refreshFromGame()).toBe(false);
        });

        test('everything hand-edited: nothing moves, no redraw', async () => {
            withSelf();
            const { editor } = await openEditor();
            const dto = self(editor);
            dto.abilities[0].level = 1;
            dto.abilities[1].level = 1;
            dto.attackLevel = 1;
            dto.equipment[MAIN].enhancementLevel = 0;

            game.learnedAbilities = learned({ [AURA]: 45, [BERSERK]: 70 });
            game.skills = [skill('attack', 92)];
            game.equipment = [['/item_locations/two_hand', { itemHrid: SWORD, enhancementLevel: 9 }]];

            expect(editor.refreshFromGame()).toBe(false);
            expect(levels(dto)).toEqual([1, 1, null, null, null]);
            expect(dto.attackLevel).toBe(1);
            expect(dto.equipment[MAIN].enhancementLevel).toBe(0);
        });

        test('live data missing or failing: no change, no throw', async () => {
            withSelf();
            const { editor } = await openEditor();

            game.learnedAbilities = [];
            game.skills = null;
            game.equipment = [];
            expect(editor.refreshFromGame()).toBe(false);

            game.readsThrow = true;
            const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
            expect(() => editor.getEditedDTOs()).not.toThrow();
            expect(editor.refreshFromGame()).toBe(false);
            spy.mockRestore();

            expect(levels(self(editor))).toEqual([43, 66, null, null, null]);
            expect(self(editor).attackLevel).toBe(90);
        });

        test('party members are never touched', async () => {
            withSelf();
            const { editor } = await openEditor();

            game.learnedAbilities = learned({ [AURA]: 45, [BERSERK]: 70 });
            game.skills = [skill('attack', 92)];
            game.equipment = [['/item_locations/two_hand', { itemHrid: SWORD, enhancementLevel: 9 }]];
            editor.getEditedDTOs();

            const partner = editor.getEditedDTOs().player2;
            expect(levels(partner)).toEqual([20, 30, null, null, null]);
            expect(partner.attackLevel).toBe(70);
            expect(partner.equipment[MAIN].enhancementLevel).toBe(1);
        });

        test('an imported stranger is not self, and keeps their build', () => {
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            editor.openWithExternalDTO(
                { ...emptyDTO('x'), abilities: [ability(AURA, 10), null, null, null, null] },
                'Venaam'
            );

            game.learnedAbilities = learned({ [AURA]: 45 });
            game.skills = [skill('attack', 92)];

            expect(levels(editor.getEditedDTOs().player1)).toEqual([10, null, null, null, null]);
            expect(editor.getEditedDTOs().player1.attackLevel).toBe(1);
        });
    });

    describe('a party handed over by the Party Finder', () => {
        test('a what-if level on the live self is kept, a live one follows', () => {
            game.itemDetailMap = { [SWORD]: { equipmentDetail: { type: MAIN } } };
            game.learnedAbilities = learned({ [AURA]: 45, [BERSERK]: 66 });
            game.skills = [skill('attack', 90)];
            game.equipment = [['/item_locations/two_hand', { itemHrid: SWORD, enhancementLevel: 8 }]];
            const el = document.createElement('div');
            const editor = new SimEditor({ editorEl: el });
            // The editor's own self, carrying hand edits, handed back as "live"
            const me = {
                ...emptyDTO('player1'),
                attackLevel: 120,
                abilities: [ability(AURA, 50), ability(BERSERK, 66), null, null, null],
                equipment: { [MAIN]: { hrid: SWORD, enhancementLevel: 12 } },
            };
            editor.loadParty([me, emptyDTO('p2')], ['Me', 'Partner'], { selfIsLive: true });

            game.learnedAbilities = learned({ [AURA]: 46, [BERSERK]: 70 });
            game.skills = [skill('attack', 91)];
            game.equipment = [['/item_locations/two_hand', { itemHrid: SWORD, enhancementLevel: 9 }]];
            const dto = editor.getEditedDTOs().player1;

            expect(levels(dto)).toEqual([50, 70, null, null, null]);
            expect(dto.attackLevel).toBe(120);
            expect(dto.equipment[MAIN].enhancementLevel).toBe(12);
        });
    });

    test('a shrine followed while a loadout is worn does not read as edited', async () => {
        const FORCE = '/guild_buffs/force_combat';
        guild.detailMap = { [FORCE]: { hrid: FORCE, isCombat: true, sortIndex: 1 } };
        guild.levels = { [FORCE]: 3 };
        withSelf();
        game.allPlayers.players[0].guildShrineLevels = { [FORCE]: 3 };
        bridge.snapshots = [{ name: 'Swap', actionTypeHrid: '/action_types/combat' }];
        bridge.mutate = () => {};
        const { editor } = await openEditor();
        editor.applyLoadoutByName('Swap');

        guild.levels = { [FORCE]: 6 };
        editor.refreshFromGame();

        expect(self(editor).guildShrineLevels[FORCE]).toBe(6);
        expect(editor.generateSimLabel()).toBe('Swap');
    });
});

describe('item icons in the shared Lab and Combat editor (#862)', () => {
    let sprite;
    const sword = '/items/test_sword';
    const food = '/items/test_food';
    const drink = '/items/test_drink';
    const gameData = {
        itemDetailMap: {
            [sword]: { name: 'Sword <rare>', equipmentDetail: { type: '/equipment_types/main_hand' } },
            [food]: {
                name: 'Food & more',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 10 },
            },
            [drink]: {
                name: 'Drink',
                categoryHrid: '/item_categories/drink',
                consumableDetail: { cooldownDuration: 100 },
            },
        },
    };
    beforeEach(() => {
        resetSpriteSheetCache();
        sprite = document.createElement('div');
        sprite.innerHTML = '<svg><use xlink:href="/static/media/items_sprite.test.svg#coin"></use></svg>';
        document.body.appendChild(sprite);
    });
    afterEach(() => {
        sprite.remove();
        for (const id of ['consumable-picker', 'consumable-backdrop', 'equipment-picker', 'equipment-backdrop']) {
            document.getElementById(`mwi-csim-${id}`)?.remove();
        }
        resetSpriteSheetCache();
    });
    test.each([false, true])('equipment and supplies render the same identities in Lab mode %s', (labMode) => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), labMode });
        const dto = {
            ...emptyDTO('p1'),
            equipment: { '/equipment_types/main_hand': { hrid: sword, enhancementLevel: 12 } },
            food: [{ hrid: food }],
            drinks: [{ hrid: drink }],
        };
        const host = document.createElement('div');
        host.innerHTML =
            editor._renderEquipmentSection(dto, gameData) + editor._renderConsumablesSection(dto, gameData);
        expect([...host.querySelectorAll('[data-sim-item-icon]')].map((icon) => icon.dataset.simItemIcon)).toEqual([
            sword,
            food,
            drink,
        ]);
        expect(host.querySelector('input[data-enhance-slot]').value).toBe('12');
        expect(host.textContent).toContain('Sword <rare>');
        expect(host.textContent).toContain('Food & more');
        expect(host.querySelector('rare')).toBeNull();
        expect(host.querySelectorAll('use')).toHaveLength(3);
        expect(
            host.querySelector('[data-equipment-slot="/equipment_types/off_hand"]').parentElement.querySelector('svg')
        ).toBeNull();
        // The phone stylesheet wraps the row by these hooks
        expect(host.querySelector('.mwi-csim-equip-row > .mwi-csim-equip-name')).not.toBeNull();
    });
    test('a worn belt is listed in the equipment section instead of dropped', () => {
        const belt = '/items/large_talisman_belt';
        const editor = new SimEditor({ editorEl: document.createElement('div'), labMode: false });
        const dto = {
            ...emptyDTO('p1'),
            equipment: { '/equipment_types/belt': { hrid: belt, enhancementLevel: 3 } },
        };
        const host = document.createElement('div');
        host.innerHTML = editor._renderEquipmentSection(dto, {
            itemDetailMap: {
                [belt]: { name: 'Large Talisman Belt', equipmentDetail: { type: '/equipment_types/belt' } },
            },
        });
        expect(host.querySelector('[data-equipment-slot="/equipment_types/belt"]')).toBeTruthy();
        expect(host.textContent).toContain('Belt');
        expect(host.textContent).toContain('Large Talisman Belt');
    });
    test.each(['equipment', 'consumable'])(
        'late popup artwork reaches the %s picker without changing selection',
        async (kind) => {
            const { watchSimIconRefresh } = await import('./sim-icon-refresh.js');
            const { default: domObserver } = await import('../../core/dom-observer.js');
            sprite.replaceChildren();
            resetSpriteSheetCache();
            const owner = document.createElement('section');
            const editorEl = document.createElement('div');
            owner.append(editorEl);
            document.body.append(owner);
            const editor = new SimEditor({ editorEl });
            const dto = { ...emptyDTO('p1'), food: [null] };
            const original = structuredClone(dto);
            const stop = watchSimIconRefresh(owner);
            try {
                if (kind === 'equipment') editor._openEquipmentPicker('/equipment_types/main_hand', dto, gameData);
                else editor._openConsumablePicker('food', 0, dto, gameData);
                const picker = document.getElementById(`mwi-csim-${kind}-picker`);
                await Promise.resolve();
                expect(picker.querySelector('[data-sim-icon-pending]')).not.toBeNull();
                sprite.innerHTML = '<svg><use href="/static/media/items_sprite.late.svg#coin"></use></svg>';
                domObserver.dispatch(sprite);
                await Promise.resolve();
                expect(picker.querySelector('[data-sim-icon-pending]')).toBeNull();
                expect(picker.querySelector('use')).not.toBeNull();
                expect(dto).toEqual(original);
                document
                    .getElementById(kind === 'equipment' ? 'mwi-csim-equip-picker-close' : 'mwi-csim-picker-close')
                    .click();
                expect(document.getElementById(`mwi-csim-${kind}-picker`)).toBeNull();
                expect(document.getElementById(`mwi-csim-${kind}-backdrop`)).toBeNull();
            } finally {
                stop();
                owner.remove();
            }
        }
    );
    test('equipment picker icons select their enclosing row and removing a slot stays icon-free', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        vi.spyOn(editor, 'renderEditor').mockImplementation(() => {});
        const dto = { ...emptyDTO('p1') };
        editor._openEquipmentPicker('/equipment_types/main_hand', dto, gameData);
        let popup = document.getElementById('mwi-csim-equipment-picker');
        popup.querySelector('svg[data-sim-item-icon]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(dto.equipment['/equipment_types/main_hand']).toEqual({ hrid: sword, enhancementLevel: 0 });
        expect(document.getElementById('mwi-csim-equipment-picker')).toBeNull();
        editor._openEquipmentPicker('/equipment_types/main_hand', dto, gameData);
        popup = document.getElementById('mwi-csim-equipment-picker');
        const clear = popup.querySelector('[data-pick-hrid=""]');
        expect(clear.querySelector('svg')).toBeNull();
        clear.click();
        expect(dto.equipment['/equipment_types/main_hand']).toBeUndefined();
        expect(document.getElementById('mwi-csim-equipment-backdrop')).toBeNull();
    });
    test('consumable picker gives in-use items icons without making them selectable and closes cleanly', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const dto = { ...emptyDTO('p1'), food: [null, { hrid: food }] };
        editor._openConsumablePicker('food', 0, dto, gameData);
        const popup = document.getElementById('mwi-csim-consumable-picker');
        const icon = popup.querySelector(`[data-sim-item-icon="${food}"]`);
        expect(icon.parentElement.textContent).toContain('(in use)');
        expect(icon.closest('[data-pick-hrid]')).toBeNull();
        popup.querySelector('#mwi-csim-picker-close').click();
        expect(document.getElementById('mwi-csim-consumable-picker')).toBeNull();
        expect(document.getElementById('mwi-csim-consumable-backdrop')).toBeNull();
    });
});

describe('ability artwork in the shared simulator editor', () => {
    let sprite;
    const heal = '/abilities/heal';
    const strike = '/abilities/water_strike';
    const data = { abilityDetailMap: { [heal]: { name: 'Heal <all>' }, [strike]: { name: 'Water Strike' } } };
    beforeEach(() => {
        resetSpriteSheetCache();
        sprite = document.createElement('div');
        sprite.innerHTML = '<svg><use xlink:href="/static/media/abilities_sprite.test.svg#heal"></use></svg>';
        document.body.appendChild(sprite);
    });
    afterEach(() => {
        sprite.remove();
        document.getElementById('mwi-csim-ability-picker')?.remove();
        document.getElementById('mwi-csim-ability-backdrop')?.remove();
        resetSpriteSheetCache();
    });
    test.each([false, true])(
        'late popup artwork preserves ability picker and trigger editor controls in Lab mode %s',
        async (labMode) => {
            const { watchSimIconRefresh } = await import('./sim-icon-refresh.js');
            const { default: domObserver } = await import('../../core/dom-observer.js');
            sprite.replaceChildren();
            resetSpriteSheetCache();
            const owner = document.createElement('section');
            const editorEl = document.createElement('div');
            owner.append(editorEl);
            document.body.append(owner);
            const editor = new SimEditor({ editorEl, labMode });
            vi.spyOn(editor, 'renderEditor').mockImplementation(() => {});
            const dto = { ...emptyDTO('p1'), abilities: [null, { hrid: heal, level: 75 }] };
            editorEl.innerHTML = editor._renderAbilitiesSection(dto, data);
            const stop = watchSimIconRefresh(owner);
            try {
                editor._openAbilityPicker(1, dto, data);
                editor._openTriggerEditor('abilities', 1, dto, data);
                const picker = document.getElementById('mwi-csim-ability-picker');
                const trigger = document.getElementById('mwi-csim-trigger-editor');
                const input = picker.querySelector('input');
                input.value = 'wat';
                input.focus();
                await Promise.resolve();
                expect(picker.querySelectorAll('[data-sim-icon-pending]')).toHaveLength(2);
                expect(trigger.querySelectorAll('[data-sim-icon-pending]')).toHaveLength(1);
                sprite.innerHTML = '<svg><use xlink:href="/static/media/abilities_sprite.late.svg#heal"></use></svg>';
                domObserver.dispatch(sprite);
                await Promise.resolve();
                expect(picker.querySelectorAll('[data-sim-icon-pending]')).toHaveLength(0);
                expect(trigger.querySelectorAll('[data-sim-icon-pending]')).toHaveLength(0);
                expect(picker.querySelectorAll('use')).toHaveLength(2);
                expect(trigger.querySelectorAll('use')).toHaveLength(1);
                expect(editorEl.querySelectorAll('use')).toHaveLength(1);
                expect(picker.querySelector('input')).toBe(input);
                expect(input.value).toBe('wat');
                expect(document.activeElement).toBe(input);
                expect(dto.abilities[1]).toEqual({ hrid: heal, level: 75 });
                picker
                    .querySelector(`[data-pick-hrid="${strike}"] svg`)
                    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
                expect(dto.abilities[1]).toEqual({ hrid: strike, level: 75, triggers: null });
                expect(document.getElementById('mwi-csim-ability-picker')).toBeNull();
                document.getElementById('mwi-csim-trigger-close').click();
                expect(document.getElementById('mwi-csim-trigger-editor')).toBeNull();
                expect(document.getElementById('mwi-csim-trigger-backdrop')).toBeNull();
            } finally {
                stop();
                owner.remove();
                document.getElementById('mwi-csim-trigger-editor')?.remove();
                document.getElementById('mwi-csim-trigger-backdrop')?.remove();
            }
        }
    );
    test.each([false, true])('ability levels and empty slots remain intact in Lab mode %s', (labMode) => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), labMode });
        const dto = { ...emptyDTO('p1'), abilities: [null, { hrid: heal, level: 75 }] };
        const original = structuredClone(dto);
        const host = document.createElement('div');
        host.innerHTML = editor._renderAbilitiesSection(dto, data);
        expect(host.querySelector('[data-sim-entity-icon]').dataset.simEntityIcon).toBe(heal);
        expect(host.querySelector('[data-ability-idx="1"]').value).toBe('75');
        expect(host.textContent).toContain('Heal <all>');
        expect(host.querySelector('all')).toBeNull();
        expect(host.querySelector('[data-ability-slot="0"]').parentElement.querySelector('svg')).toBeNull();
        expect(dto).toEqual(original);
    });
    test.each([false, true])('Promote remains a readable text-only special ability in Lab mode %s', (labMode) => {
        const editor = new SimEditor({ editorEl: document.createElement('div'), labMode });
        const promote = '/abilities/promote';
        const gameData = { abilityDetailMap: { [promote]: { name: 'Promote', isSpecialAbility: true } } };
        const dto = { ...emptyDTO('p1'), abilities: [{ hrid: promote, level: 75 }] };
        const host = document.createElement('div');
        host.innerHTML = editor._renderAbilitiesSection(dto, gameData);
        expect(host.textContent).toContain('Promote');
        expect(host.querySelector('[data-ability-idx="0"]').value).toBe('75');
        expect(host.querySelector('[data-sim-entity-icon]')).toBeNull();
        editor._openAbilityPicker(0, dto, gameData);
        const choice = document.querySelector(`[data-pick-hrid="${promote}"]`);
        expect(choice.textContent).toContain('Promote');
        expect(choice.querySelector('svg, [data-sim-icon-pending]')).toBeNull();
        document.getElementById('mwi-csim-ability-picker-close').click();
    });
    test('clicking an ability image selects it and clearing/closing leaves no picker behind', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        vi.spyOn(editor, 'renderEditor').mockImplementation(() => {});
        const dto = { ...emptyDTO('p1'), abilities: [null, { hrid: heal, level: 75 }] };
        editor._openAbilityPicker(1, dto, data);
        document
            .querySelector(`[data-pick-hrid="${strike}"] svg`)
            .dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(dto.abilities[1]).toEqual({ hrid: strike, level: 75, triggers: null });
        expect(document.getElementById('mwi-csim-ability-picker')).toBeNull();
        editor._openAbilityPicker(1, dto, data);
        const clear = document.querySelector('#mwi-csim-ability-picker [data-pick-hrid=""]');
        expect(clear.querySelector('svg')).toBeNull();
        clear.click();
        expect(dto.abilities[1]).toBeNull();
        expect(document.getElementById('mwi-csim-ability-backdrop')).toBeNull();
        editor._openAbilityPicker(1, dto, data);
        document.getElementById('mwi-csim-ability-picker-close').click();
        expect(document.getElementById('mwi-csim-ability-picker')).toBeNull();
    });
});

describe('combat skill, house, shrine, and scroll artwork in the editor', () => {
    let sprite;
    beforeEach(() => {
        resetSpriteSheetCache();
        sprite = document.createElement('div');
        sprite.innerHTML = ['skills', 'misc', 'items']
            .map((sheet) => `<svg><use href="/static/media/${sheet}_sprite.test.svg#seed"></use></svg>`)
            .join('');
        document.body.appendChild(sprite);
    });
    afterEach(() => {
        sprite.remove();
        guild.detailMap = {};
        resetSpriteSheetCache();
    });
    test('all seven combat skill labels retain their level inputs', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const dto = { ...emptyDTO('p1'), attackLevel: 123 };
        const host = document.createElement('div');
        host.innerHTML = editor._renderSkillLevelsSection(dto);
        expect(
            [...host.querySelectorAll('[data-sim-entity-type="skill"]')].map((n) => n.dataset.simEntityIcon)
        ).toEqual(
            ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'].map((s) => `/skills/${s}`)
        );
        expect(host.querySelector('[data-skill="attackLevel"]').value).toBe('123');
    });
    test('houses and combat/skilling shrines use their own native misc artwork', () => {
        guild.detailMap = {
            '/guild_buffs/force_combat': { shrineHrid: '/guild_shrines/force', isCombat: true },
            '/guild_buffs/force_skilling': { shrineHrid: '/guild_shrines/force', isCombat: false },
        };
        for (const skillingMode of [false, true]) {
            const editor = new SimEditor({ editorEl: document.createElement('div'), skillingMode });
            const host = document.createElement('div');
            const dto = {
                houseRooms: { '/house_rooms/dojo': 7 },
                guildShrineLevels: { '/guild_buffs/force_combat': 4, '/guild_buffs/force_skilling': 5 },
            };
            host.innerHTML =
                editor._renderHouseRoomsSection(dto, {
                    houseRoomDetailMap: { '/house_rooms/dojo': { name: 'Dojo' } },
                }) + editor._renderGuildShrinesSection(dto);
            expect(host.querySelector('[data-sim-entity-icon="/house_rooms/dojo"] use').getAttribute('href')).toContain(
                '#house_dojo'
            );
            expect(
                host.querySelector('[data-sim-entity-icon="/guild_shrines/force"] use').getAttribute('href')
            ).toContain('#guild_shrine_force');
            expect(host.querySelector('[data-house-hrid]').value).toBe('7');
            expect(host.querySelector('[data-guild-buff]').value).toBe(skillingMode ? '5' : '4');
        }
    });
    test('scroll images preserve enabled checkboxes and Lab keeps unsupported scroll controls hidden', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const host = document.createElement('div');
        host.innerHTML = editor._renderScrollsSection({ scrollBuffs: ['/buff_types/damage'] });
        expect(host.querySelector('[data-scroll-buff="/buff_types/damage"]').checked).toBe(true);
        expect(host.querySelector('[data-sim-item-icon="/items/seal_of_combat_drop"]')).not.toBeNull();
        expect(host.querySelectorAll('[data-sim-item-icon]')).toHaveLength(7);
        const lab = new SimEditor({ editorEl: document.createElement('div'), labMode: true });
        expect(lab._renderScrollsSection({ scrollBuffs: [] })).toBe('');
    });
});

describe('Reset to Party picks your party loadout and the party zone', () => {
    const ZONE = '/actions/combat/fly';
    const COMBAT = '/action_types/combat';
    const partyInfo = ({ me = 900401, status = 'battling', actionHrid = ZONE, tier = 3, others = true } = {}) => ({
        party: { id: 5001, actionHrid, difficultyTier: tier, status },
        partySlotMap: {
            1: { characterID: 'p2', characterLoadoutID: 777, isLeader: true },
            ...(others ? { 2: { characterID: 'me', characterLoadoutID: me, isLeader: false } } : {}),
        },
    });
    const setup = (info, onResetToParty = vi.fn(() => '')) => {
        game.characterData = { character: { id: 'me', name: 'Milkman' }, partyInfo: info };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, onResetToParty });
        return { el, editor, onResetToParty };
    };

    test('applies your slot loadout by id, picking the right one of two same-named loadouts', async () => {
        bridge.snapshots = [
            { id: 111, name: 'Same', actionTypeHrid: COMBAT },
            { id: 900401, name: 'Same', actionTypeHrid: COMBAT },
        ];
        const { el, editor, onResetToParty } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        expect(bridge.applied.at(-1)).toBe(bridge.snapshots[1]);
        expect(editor.getSelectedLoadoutName()).toBe('Same');
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: ZONE, tier: 3 });
        expect(el.textContent).not.toContain('Current Gear.');
    });

    test('applied ids belong to each player and are cleared with their applied loadouts', async () => {
        const snapshots = [111, 900401, 333].map((id) => ({ id, name: 'Same', actionTypeHrid: COMBAT }));
        bridge.snapshots = snapshots;
        const { editor } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        const self = editor.getSelfHrid();
        expect(editor.getLoadoutIdFor(self)).toBe('900401');

        const other = Object.keys(editor.getEditedDTOs()).find((hrid) => hrid !== self);
        expect(other).toBeTruthy();
        editor.showPlayer(other);
        editor.applyLoadoutByName(snapshots[2]);
        expect(editor.getLoadoutIdFor(other)).toBe('333');
        expect(editor.getLoadoutIdFor(self)).toBe('900401');

        editor._forgetAppliedLoadouts(other);
        expect(editor.getLoadoutIdFor(other)).toBe('');
        expect(editor.getLoadoutIdFor(self)).toBe('900401');
        editor.showPlayer(self);
        // A name is resolved to the first combat loadout of that name, and that loadout's id is recorded
        editor.applyLoadoutByName('Same');
        expect(editor.getLoadoutIdFor(self)).toBe('111');
        editor.applyLoadoutByName(snapshots[1]);
        editor.resetToSelf();
        expect(editor.getLoadoutIdFor(self)).toBe('');
    });

    test('the button itself does it', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        const { el, editor, onResetToParty } = setup(partyInfo());
        editor.importPlayers([emptyDTO('x')], ['Stranger']);
        el.querySelector(PARTY_BTN).click();
        await vi.waitFor(() => expect(editor.getSelectedLoadoutName()).toBe('Boss'));
        expect(onResetToParty).toHaveBeenCalledTimes(1);
    });

    test('a loadout with no snapshot stays on Current Gear and says why', async () => {
        const { el, editor } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(el.textContent).toContain('Your party loadout is not available');
    });

    test('a non-combat snapshot is refused', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Brew', actionTypeHrid: '/action_types/brewing' }];
        const { el, editor } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(el.textContent).toContain('not a combat loadout');
    });

    test('No Loadout (0) in your slot stays on Current Gear with no message, whatever the action says', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        game.actions = [{ actionHrid: ZONE, characterLoadoutID: 900401, isDone: false, ordinal: 1 }];
        const { el, editor } = setup(partyInfo({ me: 0 }));
        await editor.resetToParty({ fromButton: true });
        expect(editor.getSelectedLoadoutName()).toBe('');
        expect(el.textContent).not.toContain('party loadout is not');
    });

    test('a dungeon run (empty slot map) falls back to the running combat action', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        const den = '/actions/combat/chimerical_den';
        game.actions = [{ actionHrid: den, characterLoadoutID: 900401, isDone: false, ordinal: 1 }];
        const info = { party: { id: 1, actionHrid: den, difficultyTier: 1, status: 'battling' }, partySlotMap: {} };
        const { editor, onResetToParty } = setup(info);
        await editor.resetToParty({ fromButton: true });
        expect(editor.getSelectedLoadoutName()).toBe('Boss');
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: den, tier: 1 });
    });

    test('no party zone: the zone is left alone and each case says its own reason', async () => {
        const NOT_IN = 'You are not in a party';
        const STALE = 'Your party data is out of date';
        const NO_ZONE = 'The party has no zone set';
        const cases = [
            [partyInfo({ status: 'disbanded' }), STALE],
            [partyInfo({ actionHrid: '' }), NO_ZONE],
            [partyInfo({ actionHrid: '/actions/foraging/x' }), NO_ZONE],
            [null, NOT_IN],
            [{ partySlotMap: {} }, NOT_IN],
            [partyInfo({ others: false }), STALE],
        ];
        for (const [info, expected] of cases) {
            const { el, editor, onResetToParty } = setup(info);
            await editor.resetToParty({ fromButton: true });
            expect(onResetToParty).not.toHaveBeenCalled();
            expect(el.textContent).toContain(expected);
        }
    });

    test('after a reload (login record, no party_updated yet) the party zone from the record is followed', async () => {
        bridge.snapshots = [
            { id: 900401, name: 'FromSlot', actionTypeHrid: COMBAT },
            { id: 555, name: 'FromAction', actionTypeHrid: COMBAT },
        ];
        game.actions = [{ actionHrid: ZONE, characterLoadoutID: 555, isDone: false, ordinal: 1 }];
        game.partyInfoSource = 'login';
        const { el, editor, onResetToParty } = setup(partyInfo({ tier: 2 }));
        await editor.resetToParty({ fromButton: true });
        // the loadout path still distrusts a login record and reads the running action
        expect(editor.getSelectedLoadoutName()).toBe('FromAction');
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: ZONE, tier: 2 });
        expect(el.textContent).not.toContain('out of date');
    });

    test('the party chosen zone beats the running action', async () => {
        game.partyInfoSource = 'login';
        game.actions = [{ actionHrid: '/actions/combat/swamp_planet', difficultyTier: 0, isDone: false, ordinal: 1 }];
        const { editor, onResetToParty } = setup(partyInfo({ tier: 2 }));
        await editor.resetToParty({ fromButton: true });
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: ZONE, tier: 2 });
    });

    test('a record with no combat zone falls back to the RUNNING combat action, not a queued one', async () => {
        game.partyInfoSource = 'login';
        game.actions = [
            { actionHrid: '/actions/combat/queued_zone', difficultyTier: 4, isDone: false, ordinal: 2 },
            { actionHrid: '/actions/combat/golem_cave', difficultyTier: 2, isDone: false, ordinal: 1 },
        ];
        const { editor, onResetToParty } = setup(partyInfo({ actionHrid: '' }));
        await editor.resetToParty({ fromButton: true });
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: '/actions/combat/golem_cave', tier: 2 });
    });

    test('not in a party: the zone is unchanged, with a note, even with a combat action running', async () => {
        game.partyInfoSource = 'login';
        game.actions = [{ actionHrid: ZONE, difficultyTier: 2, isDone: false, ordinal: 1 }];
        const { el, editor, onResetToParty } = setup(null);
        await editor.resetToParty({ fromButton: true });
        expect(onResetToParty).not.toHaveBeenCalled();
        expect(el.textContent).toContain('You are not in a party');
    });

    test('a party still forming never lends its member a solo fight zone', async () => {
        game.partyInfoSource = 'login';
        game.actions = [{ actionHrid: '/actions/combat/golem_cave', difficultyTier: 2, isDone: false, ordinal: 1 }];
        for (const status of ['creating', 'recruiting']) {
            const { el, editor, onResetToParty } = setup(partyInfo({ actionHrid: '', status }));
            await editor.resetToParty({ fromButton: true });
            expect(onResetToParty).not.toHaveBeenCalled();
            expect(el.textContent).toContain('The party has no zone set');
        }
    });

    test('a roster older than the login record does not reject it', async () => {
        game.partyInfoSource = 'login';
        game.partyInfoReceivedAt = 2000;
        game.battleRoster = { members: [{ characterID: 'me', characterName: 'Milkman' }], updatedAt: 1000 };
        const { editor, onResetToParty } = setup(partyInfo({ tier: 1 }));
        await editor.resetToParty({ fromButton: true });
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: ZONE, tier: 1 });
    });

    test('a fresh party_updated still wins over what the queue holds', async () => {
        game.partyInfoSource = 'party';
        game.actions = [{ actionHrid: '/actions/combat/swamp_planet', difficultyTier: 0, isDone: false, ordinal: 1 }];
        const { editor, onResetToParty } = setup(partyInfo({ tier: 3 }));
        await editor.resetToParty({ fromButton: true });
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: ZONE, tier: 3 });
    });

    test('your own solo fight does not make a login-time record out of date (a recruiting party, seen live)', async () => {
        bridge.snapshots = [
            { id: 900401, name: 'FromSlot', actionTypeHrid: COMBAT },
            { id: 555, name: 'FromAction', actionTypeHrid: COMBAT },
        ];
        game.actions = [{ actionHrid: ZONE, characterLoadoutID: 555, isDone: false, ordinal: 1 }];
        game.partyInfoSource = 'login';
        game.battleRoster = { members: [{ characterID: 'me', characterName: 'Milkman' }] };
        const { el, editor, onResetToParty } = setup(partyInfo({ status: 'recruiting', tier: 0 }));
        await editor.resetToParty({ fromButton: true });
        // The loadout path still distrusts a login record; the zone follows the party's chosen one
        expect(editor.getSelectedLoadoutName()).toBe('FromAction');
        expect(onResetToParty).toHaveBeenCalledWith({ zoneHrid: ZONE, tier: 0 });
        expect(el.textContent).not.toContain('Your party data is out of date');
    });

    test('a fight roster naming other people than the slots still marks a login-time record out of date', async () => {
        game.partyInfoSource = 'login';
        game.battleRoster = {
            members: [
                { characterID: 'me', characterName: 'Milkman' },
                { characterID: 'stranger', characterName: 'Someone' },
            ],
        };
        const { el, editor, onResetToParty } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        expect(onResetToParty).not.toHaveBeenCalled();
        expect(el.textContent).toContain('Your party data is out of date');
    });

    test('the remembered name and id are both written for the character who picked, even across a switch', async () => {
        const second = { id: 900401, name: 'Same', actionTypeHrid: COMBAT };
        bridge.snapshots = [{ id: 111, name: 'Same', actionTypeHrid: COMBAT }, second];
        const { editor } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        await vi.waitFor(() => expect(settings.values.get('simEditorLoadoutId')).toBe('900401'));
        settings.writes = [];
        let release;
        settings.writeHold = new Promise((resolve) => (release = resolve));
        const saving = editor._saveLoadoutMemory();
        game.charId = 'other';
        release();
        await saving;
        settings.writeHold = null;
        expect(settings.writes.map((w) => w.owner)).toEqual(['me', 'me']);
        expect(settings.writes.map((w) => w.base).sort()).toEqual(['simEditorLoadoutId', 'simEditorLoadoutName']);
    });

    test('a reset to self landing mid-build wins over the party loadout and zone', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        const { editor, onResetToParty } = setup(partyInfo());
        let release;
        game.buildHold = new Promise((resolve) => (release = resolve));
        const pending = editor.resetToParty({ fromButton: true });
        expect(editor.resetToSelf()).toBe(true);
        release();
        await pending;
        expect(onResetToParty).not.toHaveBeenCalled();
        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('a zone the owner could not set is reported with the owner note', async () => {
        const { el, editor } = setup(
            partyInfo(),
            vi.fn(() => 'Not in list.')
        );
        await editor.resetToParty({ fromButton: true });
        expect(el.textContent).toContain('Not in list.');
    });

    test('Fetch applies your loadout but leaves the zone alone', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        const { editor, onResetToParty } = setup(partyInfo());
        await editor.resetToParty({ withLoadout: true });
        expect(onResetToParty).not.toHaveBeenCalled();
        expect(editor.getSelectedLoadoutName()).toBe('Boss');
    });

    test('a plain resetToParty changes neither', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        const { editor, onResetToParty } = setup(partyInfo());
        await editor.resetToParty();
        expect(onResetToParty).not.toHaveBeenCalled();
        expect(editor.getSelectedLoadoutName()).toBe('');
    });

    test('the party loadout picked among same-named ones is remembered by id and comes back as itself', async () => {
        const first = { id: 111, name: 'Same', actionTypeHrid: COMBAT };
        const second = { id: 900401, name: 'Same', actionTypeHrid: COMBAT };
        bridge.snapshots = [first, second];
        const one = setup(partyInfo());
        await one.editor.resetToParty({ fromButton: true });
        expect(bridge.applied.at(-1)).toBe(second);
        await vi.waitFor(() => expect(settings.values.get('simEditorLoadoutId')).toBe('900401'));
        expect(settings.values.get('simEditorLoadoutName')).toBe('Same');

        // A later opening restores the second, not the first of the same name
        bridge.applied = [];
        const reopened = setup(partyInfo());
        await reopened.editor.initEditor();
        expect(bridge.applied.at(-1)).toBe(second);
    });

    test('memory from an older build (a name, no id) restores by name; a stale id never overrides the name', async () => {
        const first = { id: 111, name: 'Same', actionTypeHrid: COMBAT };
        const second = { id: 900401, name: 'Other', actionTypeHrid: COMBAT };
        bridge.snapshots = [first, second];
        settings.values.set('simEditorLoadoutName', 'Same');
        const old = setup(partyInfo());
        await old.editor.initEditor();
        expect(bridge.applied.at(-1)).toBe(first);
        // An older build rewrote the name over a newer build's id for another loadout
        settings.values.set('simEditorLoadoutId', '900401');
        bridge.applied = [];
        const stale = setup(partyInfo());
        await stale.editor.initEditor();
        expect(bridge.applied.at(-1)).toBe(first);
    });

    test('a loadout applied by name remembers the id of the loadout the name resolved to', async () => {
        const second = { id: 900401, name: 'Same', actionTypeHrid: COMBAT };
        bridge.snapshots = [{ id: 111, name: 'Same', actionTypeHrid: COMBAT }, second];
        const { editor } = setup(partyInfo());
        await editor.resetToParty({ fromButton: true });
        editor.applyLoadoutByName('Same');
        await vi.waitFor(() => expect(settings.values.get('simEditorLoadoutId')).toBe('111'));
    });

    test('a character switch during the rebuild applies nothing', async () => {
        bridge.snapshots = [{ id: 900401, name: 'Boss', actionTypeHrid: COMBAT }];
        const { editor, onResetToParty } = setup(partyInfo());
        let release;
        game.buildHold = new Promise((resolve) => (release = resolve));
        const pending = editor.resetToParty({ fromButton: true });
        game.charId = 'other';
        release();
        await pending;
        expect(onResetToParty).not.toHaveBeenCalled();
        expect(editor.getSelectedLoadoutName()).toBe('');
    });
});

describe('reordering abilities in Configure', () => {
    const ab = (hrid, level, triggers = null) => ({ hrid, level, triggers });
    const AURA = ab('/abilities/fierce_aura', 40);
    const A = ab('/abilities/a', 11, [{ dependencyHrid: '/x', conditionHrid: '/y', comparatorHrid: '/z', value: 5 }]);
    const B = ab('/abilities/b', 22);
    const C = ab('/abilities/c', 33);
    const hrids = (editor) => editor.getEditedDTOs().player1.abilities.map((slot) => slot?.hrid ?? null);

    async function loaded(abilities = [AURA, A, B, C, null]) {
        game.allPlayers.players[0] = { ...emptyDTO('player1'), abilities: structuredClone(abilities) };
        const el = document.createElement('div');
        document.body.appendChild(el);
        const editor = new SimEditor({ editorEl: el });
        await editor.initEditor({ restoreLoadout: false });
        return { el, editor };
    }
    const button = (el, slot, direction) => el.querySelector(`[data-ability-move="${slot}:${direction}"]`);

    test('moves down and up, carrying level and trigger rows', async () => {
        const { editor } = await loaded();
        expect(editor.moveAbility(1, 1)).toEqual({ moved: true, reason: '' });
        const dto = editor.getEditedDTOs().player1;
        expect(hrids(editor)).toEqual(['/abilities/fierce_aura', '/abilities/b', '/abilities/a', '/abilities/c', null]);
        expect(dto.abilities[2].level).toBe(11);
        expect(dto.abilities[2].triggers).toEqual(A.triggers);
        expect(editor.moveAbility(2, -1).moved).toBe(true);
        expect(hrids(editor)[1]).toBe('/abilities/a');
    });

    test('the buttons move it, keep the Abilities section open and put focus on the moved row', async () => {
        const { el, editor } = await loaded();
        el.querySelector('[data-toggle="ability-section"]').click();
        button(el, 1, 1).click();
        expect(hrids(editor)[2]).toBe('/abilities/a');
        expect(document.activeElement).toBe(button(el, 2, 1));
    });

    test('top and bottom limits, empty slots and the special slot have no live button', async () => {
        const { el, editor } = await loaded();
        expect(el.querySelector('[data-ability-move^="0:"]')).toBeNull();
        expect(button(el, 1, -1).disabled).toBe(true);
        expect(button(el, 1, -1).title).toBe('Top of the order');
        expect(button(el, 1, -1).getAttribute('aria-label')).toContain('Top of the order');
        expect(button(el, 1, 1).disabled).toBe(false);
        expect(button(el, 1, 1).title).toContain('cast later');
        expect(button(el, 3, 1).disabled).toBe(false);
        expect(el.querySelector('[data-ability-move^="4:"]')).toBeNull();
        expect(editor.moveAbility(1, -1)).toEqual({ moved: false, reason: 'limit' });
        expect(editor.moveAbility(0, 1)).toEqual({ moved: false, reason: 'special' });
        expect(editor.moveAbility(4, -1)).toEqual({ moved: false, reason: 'empty' });
        expect(hrids(editor)).toEqual(['/abilities/fierce_aura', '/abilities/a', '/abilities/b', '/abilities/c', null]);
    });

    test('a full bar stops at the last slot', async () => {
        const { el, editor } = await loaded([AURA, A, B, C, ab('/abilities/d', 5)]);
        expect(button(el, 4, 1).disabled).toBe(true);
        expect(button(el, 4, 1).title).toBe('Bottom of the order');
        expect(editor.moveAbility(4, 1).reason).toBe('limit');
    });

    test('an ability moves into a free slot', async () => {
        const { editor } = await loaded();
        expect(editor.moveAbility(3, 1).moved).toBe(true);
        expect(hrids(editor)).toEqual(['/abilities/fierce_aura', '/abilities/a', '/abilities/b', null, '/abilities/c']);
    });

    test('a slot the Intelligence level has not opened is refused and its button is off', async () => {
        game.gameData = {
            itemDetailMap: {},
            abilityDetailMap: {},
            houseRoomDetailMap: {},
            abilitySlotsLevelRequirementList: [0, 1, 1, 1, 90, 120],
        };
        const { el, editor } = await loaded([AURA, A, B, C, null]);
        // intelligenceLevel 1: slots 3 and 4 (list entries 4 and 5) are shut
        expect(editor.moveAbility(2, 1)).toEqual({ moved: false, reason: 'locked' });
        expect(button(el, 2, 1).disabled).toBe(true);
        expect(button(el, 2, 1).title).toBe('Slot 3 needs Intelligence 90');
        expect(editor.moveAbility(1, 1).moved).toBe(true);
    });

    test('typing a new Intelligence level refreshes which moves are offered, without a redraw', async () => {
        game.gameData = {
            itemDetailMap: {},
            abilityDetailMap: {},
            houseRoomDetailMap: {},
            abilitySlotsLevelRequirementList: [0, 1, 1, 1, 90, 120],
        };
        const { el, editor } = await loaded([AURA, A, B, C, null]);
        const intelligence = el.querySelector('[data-skill="intelligenceLevel"]');
        expect(intelligence).not.toBeNull();
        expect(button(el, 2, 1).disabled).toBe(true);

        intelligence.value = '90';
        intelligence.dispatchEvent(new Event('change'));
        expect(el.querySelector('[data-skill="intelligenceLevel"]')).toBe(intelligence);
        expect(button(el, 2, 1).disabled).toBe(false);
        expect(button(el, 2, 1).title).toContain('cast later');
        expect(button(el, 3, -1).disabled).toBe(false);

        intelligence.value = '5';
        intelligence.dispatchEvent(new Event('change'));
        expect(button(el, 2, 1).disabled).toBe(true);
        expect(button(el, 2, 1).title).toBe('Slot 3 needs Intelligence 90');
        expect(editor.moveAbility(2, 1).moved).toBe(false);
    });

    test('an ability sitting in a locked slot says its slot is locked', async () => {
        game.gameData = {
            itemDetailMap: {},
            abilityDetailMap: {},
            houseRoomDetailMap: {},
            abilitySlotsLevelRequirementList: [0, 1, 1, 1, 90, 120],
        };
        const { el } = await loaded([AURA, A, B, C, null]);
        expect(button(el, 3, -1).disabled).toBe(true);
        expect(button(el, 3, -1).title).toBe('Slot 3 is locked (needs Intelligence 90)');
    });

    test('the ability rows carry the phone stylesheet hooks', async () => {
        const { el } = await loaded();
        expect(el.querySelectorAll('.mwi-csim-ability-row')).toHaveLength(4);
        expect(el.querySelector('.mwi-csim-ability-row .mwi-csim-ability-name')).not.toBeNull();
    });

    test('the edit is visible to the build signature and the export order', async () => {
        const { editor } = await loaded();
        const before = JSON.stringify(editor.getEditedDTOs().player1);
        editor.moveAbility(1, 1);
        expect(JSON.stringify(editor.getEditedDTOs().player1)).not.toBe(before);
        editor.moveAbility(2, -1);
        expect(JSON.stringify(editor.getEditedDTOs().player1)).toBe(before);
    });

    test('a reordered ability keeps following the game level (matched by ability, not position)', async () => {
        game.learnedAbilities = [{ abilityHrid: '/abilities/a', level: 15 }];
        const { editor } = await loaded();
        editor.moveAbility(1, 1);
        const dto = editor.getEditedDTOs().player1;
        expect(dto.abilities.find((slot) => slot?.hrid === '/abilities/a').level).toBe(15);
    });

    test('a reorder does not bring back the untouched-party reload', async () => {
        const { editor } = await loaded();
        expect(editor._isUntouchedParty()).toBe(true);
        editor.moveAbility(1, 1);
        expect(editor._isUntouchedParty()).toBe(false);
    });
});

describe('the owner is told when the whole roster is replaced', () => {
    const make = () => {
        const calls = [];
        const editor = new SimEditor({
            editorEl: document.createElement('div'),
            onScenarioReplaced: () => calls.push('replaced'),
        });
        return { editor, calls };
    };

    test('an external profile, a party load and a pasted party each say so once', () => {
        const { editor, calls } = make();
        editor.openWithExternalDTO(emptyDTO('player1'), 'Venaam');
        expect(calls).toHaveLength(1);
        editor.loadParty([emptyDTO('player1'), emptyDTO('player2')], ['Milkman', 'Partner']);
        expect(calls).toHaveLength(2);
        editor.replaceParty([emptyDTO('player1')], ['Bessie']);
        expect(calls).toHaveLength(3);
    });

    test('a hand edit and a reset to self do not', () => {
        const { editor, calls } = make();
        editor.openWithExternalDTO(emptyDTO('player1'), 'Venaam');
        calls.length = 0;
        editor.getEditedDTOs().player1.attackLevel = 99;
        editor.resetToSelf();
        expect(calls).toHaveLength(0);
    });

    test('a listener that throws does not stop the load', () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const editor = new SimEditor({
            editorEl: document.createElement('div'),
            onScenarioReplaced: () => {
                throw new Error('boom');
            },
        });
        editor.openWithExternalDTO(emptyDTO('player1'), 'Venaam');
        expect(editor.getEditedDTOs().player1).toBeTruthy();
        expect(errors).toHaveBeenCalled();
        errors.mockRestore();
    });
});

describe('the owner is told when the live character is loaded back', () => {
    test('Reset to Me and Reset to Party say so; a hand edit and an external load do not', async () => {
        const calls = [];
        const editor = new SimEditor({
            editorEl: document.createElement('div'),
            onRosterReloaded: () => calls.push('reloaded'),
        });
        editor.openWithExternalDTO(emptyDTO('player1'), 'Venaam');
        editor.getEditedDTOs().player1.attackLevel = 99;
        expect(calls).toHaveLength(0);
        editor.resetToSelf();
        expect(calls).toHaveLength(1);
        await editor.resetToParty();
        expect(calls).toHaveLength(2);
    });

    test('a listener that throws does not stop the reset', () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const editor = new SimEditor({
            editorEl: document.createElement('div'),
            onRosterReloaded: () => {
                throw new Error('boom');
            },
        });
        expect(editor.resetToSelf()).toBe(true);
        expect(errors).toHaveBeenCalled();
        errors.mockRestore();
    });
});

describe('the first load of a panel is not a reload', () => {
    test('a first load, a profile-arrival rebuild and a first reset do not say the live character was loaded back', async () => {
        const calls = [];
        const editor = new SimEditor({
            editorEl: document.createElement('div'),
            onRosterReloaded: () => calls.push('reloaded'),
        });
        await editor.initEditor({ restoreLoadout: false });
        expect(calls).toHaveLength(0);
        // The automatic rebuild when a party member's profile arrives is a plain initEditor too
        await editor.initEditor({ restoreLoadout: false });
        expect(calls).toHaveLength(0);
        // A reset of an editor never loaded is a first load as well
        const fresh = new SimEditor({
            editorEl: document.createElement('div'),
            onRosterReloaded: () => calls.push('fresh'),
        });
        await fresh.resetToParty();
        expect(calls).toHaveLength(0);
    });
});

describe('the real reset paths tell the owner the live character is back', () => {
    const stranger = () => {
        const calls = [];
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, onRosterReloaded: () => calls.push('reloaded') });
        editor.openWithExternalDTO(emptyDTO('player1'), 'Venaam');
        return { el, editor, calls };
    };

    test('the Reset to Party button', async () => {
        game.characterData.partyInfo = { partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'them' } } };
        const { el, calls } = stranger();
        el.querySelector('[data-reset-players="party"]').click();
        await vi.waitFor(() => expect(calls).toHaveLength(1));
    });

    test('the Reset to Me button', () => {
        const { el, calls } = stranger();
        el.querySelector('[data-reset-players="self"]').click();
        expect(calls).toHaveLength(1);
    });

    test('a rebuild that a newer scenario beat does not say so', async () => {
        const { editor, calls } = stranger();
        const rebuilding = editor.resetToParty();
        editor.openWithExternalDTO(emptyDTO('player1'), 'Other');
        await rebuilding;
        expect(calls).toHaveLength(0);
    });
});

describe('the owner is told when one slot is replaced by an import', () => {
    const open = async () => {
        const calls = [];
        const el = document.createElement('div');
        const editor = new SimEditor({
            editorEl: el,
            onPlayerReplaced: (hrid, wasSelf) => calls.push([hrid, wasSelf]),
        });
        await editor.initEditor({ restoreLoadout: false });
        return { el, editor, calls };
    };
    const importInto = (el, mode) => {
        game.parseImport = () => ({ players: [emptyDTO('player1')], names: ['Pasted'], skipped: [] });
        el.querySelector('#mwi-csim-import-text').value = 'whatever';
        el.querySelector(mode).click();
    };

    test('the live character slot: wasSelf', async () => {
        const { el, calls } = await open();
        importInto(el, '#mwi-csim-import-replace');
        expect(calls).toEqual([['player1', true]]);
    });

    test("a party partner's slot: not self", async () => {
        const { el, calls } = await open();
        el.querySelector('[data-edit-tab="player2"]').click();
        importInto(el, '#mwi-csim-import-replace');
        expect(calls).toEqual([['player2', false]]);
    });

    test('adding a player tells nobody: nobody is gone', async () => {
        const { el, calls } = await open();
        importInto(el, '#mwi-csim-import-go');
        expect(calls).toEqual([]);
    });
});

describe('party controls by mode', () => {
    const openWithParty = async (options = {}) => {
        game.characterData.partyInfo = {
            partySlotMap: { 1: { characterID: 'me' }, 2: { characterID: 'a', characterName: 'Ally' } },
        };
        game.allPlayers = { ...game.allPlayers, missingMembers: ['Ally'] };
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, ...options });
        await editor.initEditor();
        return { el, editor };
    };

    test('the combat editor shows Reset to Party, the party note and the Not loaded warning', async () => {
        const { el } = await openWithParty();

        expect(el.querySelector('[data-reset-players="party"]')).toBeTruthy();
        expect(el.textContent).toContain('Party as of');
        expect(el.textContent).toContain('Not loaded: Ally');
    });

    test.each([
        ['lab', { labMode: true }],
        ['skilling', { labMode: true, skillingMode: true }],
    ])('the %s editor shows none of them, and keeps Reset to Me', async (_name, options) => {
        const { el, editor } = await openWithParty(options);

        expect(el.querySelector('[data-reset-players="self"]')).toBeTruthy();
        expect(el.querySelector('[data-reset-players="party"]')).toBeNull();
        expect(el.textContent).not.toContain('Reset to Party');
        expect(el.textContent).not.toContain('Party as of');
        expect(el.textContent).not.toContain('Not loaded');

        // A party change must not redraw an editor that shows nothing about it
        game.battleParty = [
            { characterID: 'me', characterName: 'Milkman' },
            { characterID: 'b', characterName: 'Buddy' },
        ];
        expect(editor.refreshFromGame()).toBe(false);
    });
});

/**
 * A combat level typed into the Skill Levels box moves who is highest in the party, so every member's level-gap
 * debuff has to follow it: a run reads `debuffOnLevelGap` off the DTO as it stands.
 */
describe('typing a combat level recomputes the level-gap debuffs', () => {
    const typeSkill = (el, key, value) => {
        const input = el.querySelector(`[data-skill="${key}"]`);
        input.value = String(value);
        input.dispatchEvent(new Event('change'));
    };
    const partyOfTwo = () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        editor.importPlayers(
            [emptyDTO('low'), { ...emptyDTO('high'), attackLevel: 100, meleeLevel: 100 }],
            ['Low', 'High']
        );
        return { el, editor };
    };

    test('raising the lower player to the top level lifts their penalty', () => {
        const { el, editor } = partyOfTwo();
        expect(editor._editedDTOs.player1.debuffOnLevelGap).toBeLessThan(0);
        el.querySelector('[data-edit-tab="player1"]').click();

        typeSkill(el, 'attackLevel', 100);
        typeSkill(el, 'meleeLevel', 100);

        expect(editor.getEditedDTOs().player1.debuffOnLevelGap).toBe(0);
        expect(editor.getEditedDTOs().player2.debuffOnLevelGap).toBe(0);
    });

    test('lowering the top player lifts the penalty off the one below', () => {
        const { el, editor } = partyOfTwo();
        expect(editor._editedDTOs.player1.debuffOnLevelGap).toBeLessThan(0);
        el.querySelector('[data-edit-tab="player2"]').click();

        typeSkill(el, 'attackLevel', 1);
        typeSkill(el, 'meleeLevel', 1);

        expect(editor.getEditedDTOs().player1.debuffOnLevelGap).toBe(0);
    });

    test('a level typed and then reverted with Current Gear gives the other player their penalty back', () => {
        const { el, editor } = partyOfTwo();
        expect(editor._editedDTOs.player2.debuffOnLevelGap).toBe(0);
        el.querySelector('[data-edit-tab="player1"]').click();
        typeSkill(el, 'attackLevel', 200);
        typeSkill(el, 'meleeLevel', 200);
        expect(editor._editedDTOs.player2.debuffOnLevelGap).toBeLessThan(0);

        // Current Gear puts player 1's build back as it was loaded, typed levels included
        bridge.snapshots = [{ id: 1, name: 'Tank', actionTypeHrid: '/action_types/combat' }];
        editor.renderEditor();
        const select = () => el.querySelector('#mwi-csim-loadout-select');
        select().value = 'Tank';
        select().dispatchEvent(new Event('change'));
        select().value = '';
        select().dispatchEvent(new Event('change'));

        expect(editor._editedDTOs.player1.attackLevel).toBe(1);
        expect(editor._editedDTOs.player2.debuffOnLevelGap).toBe(0);
    });
});

/**
 * Typed levels stop at the game's cap, as the enhancement, house room and shrine boxes do and as an import does:
 * the box's own `max` only limits the spinner, not what is typed.
 */
describe('typed skill and ability levels stop at the cap', () => {
    const type = (el, selector, value) => {
        const input = el.querySelector(selector);
        input.value = String(value);
        input.dispatchEvent(new Event('change'));
        return input;
    };
    const editorWithAbility = () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el });
        const dto = emptyDTO('p');
        dto.abilities = [null, { hrid: '/abilities/fireball', level: 5, triggers: null }, null, null, null];
        editor.importPlayers([dto], ['P']);
        return { el, editor };
    };

    test('a skill level above the cap is cut to it, and 0 becomes 1', () => {
        const { el, editor } = editorWithAbility();
        const input = type(el, '[data-skill="attackLevel"]', 9999);
        expect(editor._editedDTOs.player1.attackLevel).toBe(200);
        expect(input.value).toBe('200');
        type(el, '[data-skill="attackLevel"]', 0);
        expect(editor._editedDTOs.player1.attackLevel).toBe(1);
    });

    test('an ability level above the cap is cut to it', () => {
        const { el, editor } = editorWithAbility();
        const input = type(el, '[data-ability-idx="1"]', 5000);
        expect(editor._editedDTOs.player1.abilities[1].level).toBe(200);
        expect(input.value).toBe('200');
    });

    test('a level inside the cap is kept as typed', () => {
        const { el, editor } = editorWithAbility();
        type(el, '[data-skill="attackLevel"]', 137);
        type(el, '[data-ability-idx="1"]', 88);
        expect(editor._editedDTOs.player1.attackLevel).toBe(137);
        expect(editor._editedDTOs.player1.abilities[1].level).toBe(88);
    });
});

/**
 * The engine adds up every worn slot, so a two-hand weapon left beside a main hand or an off hand would count
 * both. The game never wears them together: a two-hand weapon takes both hands.
 */
describe('equipment picker keeps two-hand weapons apart from one-hand slots', () => {
    const TWO = '/equipment_types/two_hand';
    const MAIN = '/equipment_types/main_hand';
    const OFF = '/equipment_types/off_hand';
    const items = {
        '/items/staff': { name: 'Staff', itemLevel: 1, equipmentDetail: { type: TWO, levelRequirements: [] } },
        '/items/sword': { name: 'Sword', itemLevel: 1, equipmentDetail: { type: MAIN, levelRequirements: [] } },
        '/items/shield': { name: 'Shield', itemLevel: 1, equipmentDetail: { type: OFF, levelRequirements: [] } },
    };
    const pick = (editor, slot, hrid) => {
        editor._openEquipmentPicker(slot, editor._editedDTOs.player1, { itemDetailMap: items });
        document.querySelector(`#mwi-csim-equipment-picker [data-pick-hrid="${hrid}"]`).click();
    };
    const editorWearing = (equipment) => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        editor.importPlayers([{ ...emptyDTO('p'), equipment }], ['P']);
        return editor;
    };
    afterEach(() => {
        for (const id of ['equipment-picker', 'equipment-backdrop'])
            document.getElementById(`mwi-csim-${id}`)?.remove();
    });

    test('a two-hand weapon replaces the main hand and the off hand', () => {
        const editor = editorWearing({
            [MAIN]: { hrid: '/items/sword', enhancementLevel: 3 },
            [OFF]: { hrid: '/items/shield', enhancementLevel: 2 },
        });
        pick(editor, TWO, '/items/staff');
        expect(Object.keys(editor._editedDTOs.player1.equipment)).toEqual([TWO]);
    });

    test.each([
        [MAIN, '/items/sword'],
        [OFF, '/items/shield'],
    ])('a %s item replaces the two-hand weapon', (slot, hrid) => {
        const editor = editorWearing({ [TWO]: { hrid: '/items/staff', enhancementLevel: 4 } });
        pick(editor, slot, hrid);
        expect(Object.keys(editor._editedDTOs.player1.equipment)).toEqual([slot]);
    });

    test('a main hand beside an off hand leaves the off hand alone', () => {
        const editor = editorWearing({ [OFF]: { hrid: '/items/shield', enhancementLevel: 2 } });
        pick(editor, MAIN, '/items/sword');
        expect(editor._editedDTOs.player1.equipment[OFF]).toEqual({ hrid: '/items/shield', enhancementLevel: 2 });
        expect(editor._editedDTOs.player1.equipment[MAIN].hrid).toBe('/items/sword');
    });
});

describe('Switch weapon button', () => {
    test('drawn beside the weapon worn and pressed for the open player', () => {
        const el = document.createElement('div');
        const onWeaponSwitch = vi.fn();
        const editor = new SimEditor({ editorEl: el, onWeaponSwitch });
        const second = {
            ...emptyDTO('y'),
            equipment: { '/equipment_types/two_hand': { hrid: '/items/taurus_slasher', enhancementLevel: 10 } },
        };
        editor.importPlayers([emptyDTO('x'), second], ['Stranger A', 'Stranger B']);
        const buttons = el.querySelectorAll('[data-weapon-switch]');
        expect(buttons).toHaveLength(1);
        expect(buttons[0].closest('.mwi-csim-row').querySelector('[data-equipment-slot]').dataset.equipmentSlot).toBe(
            '/equipment_types/two_hand'
        );
        buttons[0].click();
        expect(onWeaponSwitch).toHaveBeenCalledWith(editor.getActiveEditPlayer());
        expect(onWeaponSwitch.mock.calls[0][0]).toBe('player2');
    });

    test('beside the empty main hand when no weapon is worn; not drawn without the callback (the Lab)', () => {
        const el = document.createElement('div');
        const editor = new SimEditor({ editorEl: el, onWeaponSwitch: () => {} });
        editor.importPlayers([emptyDTO('x')], ['Stranger A']);
        const button = el.querySelector('[data-weapon-switch]');
        expect(button.closest('.mwi-csim-row').querySelector('[data-equipment-slot]').dataset.equipmentSlot).toBe(
            '/equipment_types/main_hand'
        );
        const lab = document.createElement('div');
        new SimEditor({ editorEl: lab }).importPlayers([emptyDTO('x')], ['Stranger A']);
        expect(lab.querySelector('[data-weapon-switch]')).toBeNull();
    });
});
