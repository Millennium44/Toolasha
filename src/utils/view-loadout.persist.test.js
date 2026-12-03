/**
 * Party View Loadouts survive a reload: saved to (mocked) storage as they are captured,
 * read back by `restorePartyLoadouts`, and answered by `getLoadout` beside this page's own
 * captures.
 *
 * The worst outcome is the sim wearing one player's gear under another's name, another
 * logged-in character's capture, or one past the age limit; most cases below are about that.
 * Fixtures follow the reply as measured on the test server: no top-level character id or
 * context, gear keyed `/item_locations/<slot>`, rows carrying `characterID`.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    charId: 100,
    core: null,
    /** What the game core answers the next View Loadout with */
    nextReply: null,
    /** messageType → handlers, as webSocketHook.on registered them */
    handlers: new Map(),
}));

/** The settings store, kept across module reloads the way IndexedDB outlives a page */
const disk = vi.hoisted(() => ({
    values: new Map(),
    /** A promise every read waits on, so a test can hold a restore open */
    getHold: null,
    /** false | 'refuse' (set resolves false) | 'throw' */
    setFails: false,
    /** A promise every write waits on before it lands, so a test can let another tab write first */
    setHold: null,
}));

vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => game.charId },
}));
vi.mock('../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            if (!game.handlers.has(type)) game.handlers.set(type, []);
            game.handlers.get(type).push(handler);
        },
        off: (type, handler) => {
            const list = game.handlers.get(type) || [];
            const index = list.indexOf(handler);
            if (index > -1) list.splice(index, 1);
        },
    },
}));
vi.mock('../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (disk.getHold) await disk.getHold;
            return disk.values.has(key) ? structuredClone(disk.values.get(key)) : fallback;
        },
        // As storage.js does: a fold runs against what is stored when the write lands
        set: async (key, value, _store, _immediate, options = {}) => {
            if (disk.setHold) await disk.setHold;
            if (disk.setFails === 'throw') throw new Error('QuotaExceededError');
            if (disk.setFails === 'refuse') return false;
            const current = disk.values.has(key) ? structuredClone(disk.values.get(key)) : undefined;
            const next = typeof options?.fold === 'function' ? (options.fold(current, value) ?? value) : value;
            disk.values.set(key, structuredClone(next));
            return true;
        },
    },
}));
vi.mock('./profile-command.js', () => ({ getGameCore: () => game.core }));

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const KEY = 'toolasha_local_partyLoadouts';

/** A fresh copy of the module, as a page reload gets */
async function freshModule() {
    vi.resetModules();
    game.handlers.clear();
    return import('./view-loadout.js');
}

function deliver(message) {
    for (const handler of game.handlers.get(message.type) || []) handler(message);
}

/**
 * A `loadout_shared` reply.
 * @param {number} id - The character id the rows carry; null for rows with none
 * @param {string} name
 * @param {{hasLoadout?: boolean, weapon?: string, enhancement?: number}} [options]
 */
function reply(id, name, { hasLoadout = true, weapon = '/items/rippling_trident', enhancement = 7 } = {}) {
    const row = (extra) => (id === null ? extra : { ...extra, characterID: id });
    return {
        type: 'loadout_shared',
        loadout: {
            sharableCharacter: { name, gameMode: 'standard', isOnline: true, actionType: '/action_types/combat' },
            hasLoadout,
            actionTypeHrid: '/action_types/combat',
            wearableItemMap: hasLoadout
                ? {
                      '/item_locations/main_hand': row({
                          itemLocationHrid: '/item_locations/main_hand',
                          itemHrid: weapon,
                          enhancementLevel: enhancement,
                          count: 1,
                      }),
                      '/item_locations/head': row({
                          itemLocationHrid: '/item_locations/head',
                          itemHrid: '/items/crimson_helmet',
                          enhancementLevel: 5,
                          count: 1,
                      }),
                  }
                : {},
            missingItemLocationHridMap: {},
            equippedAbilities: hasLoadout
                ? [row({ abilityHrid: '/abilities/aqua_arrow', level: 40, experience: 0, slotNumber: 1 })]
                : [],
            combatConsumables: hasLoadout
                ? [{ itemHrid: '/items/spaceberry_cake', itemLocationHrid: '', count: 50 }]
                : [],
            abilityCombatTriggersMap: {},
            consumableCombatTriggersMap: {},
        },
    };
}

/**
 * Fetch one member's loadout through the module, the game answering at once, and wait
 * for the save it queues.
 */
async function capture(mod, id, name, { context = 'party', kind = '', reply: answer } = {}) {
    // One core for the module's life: it caches the core it found, so the reply is set beside it
    game.nextReply = answer || reply(id, name);
    const result = await mod.fetchLoadout({ characterId: id, name }, context, kind, { closeGameModal: false });
    await mod._partyLoadoutsSaved();
    return result;
}

/** A saved entry, as the module writes one */
function savedEntry(owner, id, name, capturedAt, options) {
    return {
        characterId: String(id),
        name,
        context: 'party',
        kind: '',
        hasLoadout: true,
        requested: true,
        capturedAt,
        ownerCharacterId: String(owner),
        loadout: reply(id, name, options).loadout,
    };
}

const weaponOf = (entry) => entry?.loadout?.wearableItemMap?.['/item_locations/main_hand']?.itemHrid ?? null;
const stored = () => disk.values.get(KEY);

let mod;

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    disk.values.clear();
    disk.getHold = null;
    disk.setFails = false;
    disk.setHold = null;
    game.charId = 100;
    game.nextReply = null;
    game.core = { handleViewProfile: () => {}, handleViewLoadout: () => deliver(game.nextReply) };
    mod = await freshModule();
});

afterEach(() => {
    mod._resetViewLoadout();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('a party loadout survives a reload', () => {
    test('a fresh module load restores it, under the member and the character who fetched it', async () => {
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { weapon: '/items/griffin_bulwark' }) });
        expect(stored().owners['100']).toHaveLength(1);

        const reloaded = await freshModule();
        expect(reloaded.getLoadout(7, 'party')).toBeNull();
        expect(await reloaded.restorePartyLoadouts()).toBe(1);

        const entry = reloaded.getLoadout(7, 'party');
        expect(entry).toMatchObject({
            characterId: '7',
            name: 'Ally',
            context: 'party',
            hasLoadout: true,
            ownerCharacterId: '100',
            capturedAt: NOW,
        });
        expect(weaponOf(entry)).toBe('/items/griffin_bulwark');
        expect(reloaded.getLoadouts()).toHaveLength(1);
        reloaded._resetViewLoadout();
    });

    test('restore is announced once, and a second call answers the first', async () => {
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(100, 7, 'Ally', NOW - HOUR)] } });
        const heard = [];
        mod.onPartyLoadoutsRestored((count) => heard.push(count));
        const first = mod.restorePartyLoadouts();
        expect(mod.restorePartyLoadouts()).toBe(first);
        await first;
        expect(heard).toEqual([1]);
    });

    test('nothing saved restores nothing and announces nothing', async () => {
        const heard = [];
        mod.onPartyLoadoutsRestored((count) => heard.push(count));
        expect(await mod.restorePartyLoadouts()).toBe(0);
        expect(heard).toEqual([]);
        expect(mod.getLoadouts()).toEqual([]);
    });
});

describe('the age limit', () => {
    test('an entry 23 hours old is restored; one 25 hours old is not, and the next save drops it', async () => {
        disk.values.set(KEY, {
            version: 1,
            owners: {
                100: [savedEntry(100, 7, 'Fresh', NOW - 23 * HOUR), savedEntry(100, 8, 'Old', NOW - 25 * HOUR)],
            },
        });
        expect(await mod.restorePartyLoadouts()).toBe(1);
        expect(mod.getLoadout(7, 'party')?.capturedAt).toBe(NOW - 23 * HOUR);
        expect(mod.getLoadout(8, 'party')).toBeNull();

        await capture(mod, 9, 'New');
        expect(
            stored()
                .owners['100'].map((entry) => entry.characterId)
                .sort()
        ).toEqual(['7', '9']);
    });

    test('a restored entry stops being answered once it passes a day in an open tab', async () => {
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(100, 7, 'Ally', NOW - 23 * HOUR)] } });
        await mod.restorePartyLoadouts();
        expect(mod.getLoadout(7, 'party')).not.toBeNull();

        vi.setSystemTime(NOW + 2 * HOUR);
        expect(mod.getLoadout(7, 'party')).toBeNull();
        expect(mod.getLoadouts()).toEqual([]);
    });

    test('an entry stamped in the future is not believed (it would never expire)', async () => {
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(100, 7, 'Ally', NOW + 6 * HOUR)] } });
        expect(await mod.restorePartyLoadouts()).toBe(0);
        expect(mod.getLoadout(7, 'party')).toBeNull();
    });
});

describe('only party captures that name their member are saved', () => {
    test('a guild trial capture is never stored', async () => {
        await capture(mod, 7, 'Ally', { context: 'guild_trial', kind: 'combat' });
        expect(mod.getLoadout(7, 'guild_trial', 'combat')).not.toBeNull();
        expect(stored()).toBeUndefined();
    });

    test('a capture with no known context (nobody asked) is never stored', async () => {
        mod.startLoadoutCapture();
        deliver(reply(7, 'Stray'));
        await mod._partyLoadoutsSaved();
        expect(mod.getLoadout(7)).not.toBeNull();
        expect(stored()).toBeUndefined();
    });

    test('a reply whose rows carry no character id (matched by name only) is used live but never stored', async () => {
        await capture(mod, 7, 'Ally', { reply: reply(null, 'Ally') });
        expect(mod.getLoadout(7, 'party')?.hasLoadout).toBe(true);
        expect(stored()).toBeUndefined();
    });

    test('a saved entry whose rows name someone else is not restored', async () => {
        const forged = savedEntry(100, 7, 'Ally', NOW - HOUR);
        forged.loadout = reply(8, 'Ally').loadout;
        disk.values.set(KEY, { version: 1, owners: { 100: [forged] } });
        expect(await mod.restorePartyLoadouts()).toBe(0);
        expect(mod.getLoadout(7, 'party')).toBeNull();
        expect(mod.getLoadout(8, 'party')).toBeNull();
    });

    test('a party reply with no loadout removes the member’s saved one', async () => {
        await capture(mod, 7, 'Ally');
        expect(stored().owners['100']).toHaveLength(1);

        vi.setSystemTime(NOW + HOUR);
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });
        expect(stored().owners['100']).toBeUndefined();

        const reloaded = await freshModule();
        expect(await reloaded.restorePartyLoadouts()).toBe(0);
        expect(reloaded.getLoadout(7, 'party')).toBeNull();
        reloaded._resetViewLoadout();
    });
});

describe('logged-in characters are kept apart', () => {
    test('two owners stored, only the current one visible, and a switch shows the other', async () => {
        disk.values.set(KEY, {
            version: 1,
            owners: {
                100: [savedEntry(100, 7, 'Ally', NOW - HOUR, { weapon: '/items/griffin_bulwark' })],
                200: [savedEntry(200, 7, 'Ally', NOW - 2 * HOUR, { weapon: '/items/rippling_trident' })],
            },
        });
        expect(await mod.restorePartyLoadouts()).toBe(2);
        expect(weaponOf(mod.getLoadout(7, 'party'))).toBe('/items/griffin_bulwark');
        expect(mod.getLoadouts().every((entry) => entry.ownerCharacterId === '100')).toBe(true);

        game.charId = 200;
        expect(weaponOf(mod.getLoadout(7, 'party'))).toBe('/items/rippling_trident');
        expect(mod.getLoadouts()).toHaveLength(1);

        game.charId = 300;
        expect(mod.getLoadout(7, 'party')).toBeNull();
        game.charId = null;
        expect(mod.getLoadouts()).toEqual([]);
    });

    test('an entry filed in one owner’s bucket but stamped with another is dropped', async () => {
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(200, 7, 'Ally', NOW - HOUR)] } });
        expect(await mod.restorePartyLoadouts()).toBe(0);
        game.charId = 200;
        expect(mod.getLoadout(7, 'party')).toBeNull();
    });

    test('saving for one character keeps another character’s saved entries', async () => {
        disk.values.set(KEY, { version: 1, owners: { 200: [savedEntry(200, 8, 'Buddy', NOW - HOUR)] } });
        await capture(mod, 7, 'Ally');
        expect(Object.keys(stored().owners).sort()).toEqual(['100', '200']);
        expect(stored().owners['200'][0].characterId).toBe('8');
    });

    test('the stored size is bounded per character and in characters', async () => {
        const owners = {};
        for (let owner = 1; owner <= mod.MAX_PERSISTED_OWNERS + 2; owner++) {
            owners[owner] = Array.from({ length: mod.MAX_PERSISTED_PER_OWNER + 5 }, (_, i) =>
                savedEntry(owner, 1000 + i, `P${i}`, NOW - HOUR - owner * 60_000 - i * 1000)
            );
        }
        disk.values.set(KEY, { version: 1, owners });
        game.charId = 999;
        await capture(mod, 7, 'Ally');

        const kept = stored().owners;
        expect(Object.keys(kept)).toHaveLength(mod.MAX_PERSISTED_OWNERS);
        // The character that just captured is the most recent, so it is kept
        expect(kept['999'].map((entry) => entry.characterId)).toEqual(['7']);
        for (const list of Object.values(kept)) expect(list.length).toBeLessThanOrEqual(mod.MAX_PERSISTED_PER_OWNER);
        // The newest of an over-full character's are the ones kept
        expect(kept['1'][0].characterId).toBe('1000');
    });
});

describe('other tabs and other characters (Codex, #1222)', () => {
    test('a save landing after another tab wrote keeps both tabs’ captures', async () => {
        let release;
        disk.setHold = new Promise((resolve) => (release = resolve));
        game.nextReply = reply(7, 'Ally');
        await mod.fetchLoadout({ characterId: 7, name: 'Ally' }, 'party', '', { closeGameModal: false });
        // Another tab, another character, writes while this tab's save is still on its way
        disk.values.set(KEY, { version: 1, owners: { 200: [savedEntry(200, 9, 'Other', NOW)] } });
        release();
        await mod._partyLoadoutsSaved();

        expect(Object.keys(stored().owners).sort()).toEqual(['100', '200']);
        expect(stored().owners['100'][0].characterId).toBe('7');
        expect(stored().owners['200'][0].characterId).toBe('9');
    });

    test('a newer fetch, a switch away and back: the newer loadout, not the copy restored at startup', async () => {
        disk.values.set(KEY, {
            version: 1,
            owners: { 100: [savedEntry(100, 7, 'Ally', NOW - HOUR, { weapon: '/items/griffin_bulwark' })] },
        });
        await mod.restorePartyLoadouts();
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { weapon: '/items/rippling_trident' }) });

        // Another character captures: this page's live captures for 100 are dropped from memory
        game.charId = 200;
        await capture(mod, 9, 'Other');
        game.charId = 100;

        expect(weaponOf(mod.getLoadout(7, 'party'))).toBe('/items/rippling_trident');
    });
});

describe('restore against a live capture', () => {
    test('a reply captured while the restore is still reading wins over its older saved copy', async () => {
        disk.values.set(KEY, {
            version: 1,
            owners: { 100: [savedEntry(100, 7, 'Ally', NOW - 3 * HOUR, { weapon: '/items/rippling_trident' })] },
        });
        let release;
        disk.getHold = new Promise((resolve) => (release = resolve));
        const restoring = mod.restorePartyLoadouts();

        vi.setSystemTime(NOW + 1000);
        game.nextReply = reply(7, 'Ally', { weapon: '/items/griffin_bulwark' });
        await mod.fetchLoadout({ characterId: 7, name: 'Ally' }, 'party', '', { closeGameModal: false });

        release();
        disk.getHold = null;
        await restoring;
        await mod._partyLoadoutsSaved();

        expect(weaponOf(mod.getLoadout(7, 'party'))).toBe('/items/griffin_bulwark');
        expect(mod.getLoadouts()).toHaveLength(1);
        expect(stored().owners['100']).toHaveLength(1);
        expect(weaponOf(stored().owners['100'][0])).toBe('/items/griffin_bulwark');
    });
});

describe('a storage failure', () => {
    test.each(['refuse', 'throw'])('a write that fails (%s) leaves the in-memory store working', async (mode) => {
        disk.setFails = mode;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await capture(mod, 7, 'Ally');
        expect(mod.getLoadout(7, 'party')?.hasLoadout).toBe(true);

        disk.setFails = false;
        await capture(mod, 8, 'Buddy');
        expect(mod.getLoadout(8, 'party')).not.toBeNull();
        // The capture whose save failed is still held, so the next save writes it too
        expect(
            stored()
                .owners['100'].map((entry) => entry.characterId)
                .sort()
        ).toEqual(['7', '8']);
    });

    test('a failed restore read leaves the live store working', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        disk.getHold = Promise.reject(new Error('read timed out'));
        disk.getHold.catch(() => {});
        expect(await mod.restorePartyLoadouts()).toBe(0);
        disk.getHold = null;
        await capture(mod, 7, 'Ally');
        expect(mod.getLoadout(7, 'party')).not.toBeNull();
    });
});

describe('two members with the same name', () => {
    test('each keeps their own loadout through a reload, looked up by id', async () => {
        await capture(mod, 7, 'Twin', { reply: reply(7, 'Twin', { weapon: '/items/griffin_bulwark' }) });
        vi.setSystemTime(NOW + 1000);
        await capture(mod, 8, 'Twin', { reply: reply(8, 'Twin', { weapon: '/items/rippling_trident' }) });

        const reloaded = await freshModule();
        expect(await reloaded.restorePartyLoadouts()).toBe(2);
        expect(weaponOf(reloaded.getLoadout(7, 'party'))).toBe('/items/griffin_bulwark');
        expect(weaponOf(reloaded.getLoadout(8, 'party'))).toBe('/items/rippling_trident');
        expect(reloaded.getLoadout(7, 'party').characterId).toBe('7');
        expect(reloaded.getLoadout(8, 'party').characterId).toBe('8');
        reloaded._resetViewLoadout();
    });
});

describe('a cleared loadout stays cleared across tabs (#1223)', () => {
    /** Every tab opened in a test, reset after it */
    let tabs = [];

    /**
     * Another page on the same character: its own copy of the module, listening on its own
     * socket. Its handlers are swapped in by {@link useTab}, since each tab hears only its replies.
     */
    async function openTab() {
        const others = new Map(game.handlers);
        vi.resetModules();
        game.handlers.clear();
        const m = await import('./view-loadout.js');
        m.startLoadoutCapture();
        const tab = { m, handlers: new Map([...game.handlers].map(([type, list]) => [type, [...list]])) };
        game.handlers.clear();
        for (const [type, list] of others) game.handlers.set(type, list);
        tabs.push(tab);
        return tab;
    }

    function useTab(tab) {
        game.handlers.clear();
        for (const [type, list] of tab.handlers) game.handlers.set(type, [...list]);
        return tab.m;
    }

    const memberIds = (owner) => (stored().owners[owner] || []).map((entry) => entry.characterId).sort();

    beforeEach(() => {
        tabs = [];
    });

    afterEach(() => {
        for (const tab of tabs) tab.m._resetViewLoadout();
    });

    /** Two tabs on character 100 that both restored members 7 and 8 */
    async function twoTabsRestored() {
        disk.values.set(KEY, {
            version: 1,
            owners: {
                100: [savedEntry(100, 7, 'Ally', NOW - 2 * HOUR), savedEntry(100, 8, 'Buddy', NOW - 2 * HOUR)],
            },
        });
        const a = await openTab();
        const b = await openTab();
        expect(await a.m.restorePartyLoadouts()).toBe(2);
        expect(await b.m.restorePartyLoadouts()).toBe(2);
        return { a, b };
    }

    test('another tab’s next capture does not write the cleared loadout back, and a reload restores none', async () => {
        const { a, b } = await twoTabsRestored();

        // Tab A hears the member cleared their loadout
        await capture(useTab(a), 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });
        expect(memberIds('100')).toEqual(['8']);

        // Tab B, still holding its restored copy of 7, captures someone else
        vi.setSystemTime(NOW + 1000);
        await capture(useTab(b), 9, 'Other');
        expect(memberIds('100')).toEqual(['8', '9']);
        // The marker outlives that write, so a third stale tab is stopped too
        expect(stored().removed).toEqual({ 100: { 7: NOW } });
        // Tab B stops offering its copy once its save has seen the marker
        expect(b.m.getLoadout(7, 'party')).toBeNull();

        const reloaded = (await openTab()).m;
        expect(await reloaded.restorePartyLoadouts()).toBe(2);
        expect(reloaded.getLoadout(7, 'party')).toBeNull();
        expect(reloaded.getLoadout(8, 'party')).not.toBeNull();
        expect(reloaded.getLoadout(9, 'party')).not.toBeNull();
    });

    test('a capture made after the cleared reply survives the marker, in another tab and on reload', async () => {
        const { a, b } = await twoTabsRestored();
        await capture(useTab(a), 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });

        vi.setSystemTime(NOW + 1000);
        await capture(useTab(b), 7, 'Ally', { reply: reply(7, 'Ally', { weapon: '/items/griffin_bulwark' }) });
        expect(memberIds('100')).toEqual(['7', '8']);
        expect(weaponOf(stored().owners['100'].find((entry) => entry.characterId === '7'))).toBe(
            '/items/griffin_bulwark'
        );

        // Tab A writing again keeps it too
        vi.setSystemTime(NOW + 2000);
        await capture(useTab(a), 9, 'Other');
        expect(memberIds('100')).toEqual(['7', '8', '9']);

        const reloaded = (await openTab()).m;
        await reloaded.restorePartyLoadouts();
        const entry = reloaded.getLoadout(7, 'party');
        expect(entry?.capturedAt).toBe(NOW + 1000);
        expect(weaponOf(entry)).toBe('/items/griffin_bulwark');
    });

    test('a removal that lands after another tab saved a newer capture keeps that capture', async () => {
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(100, 7, 'Ally', NOW - HOUR)] } });
        await mod.restorePartyLoadouts();
        let release;
        disk.setHold = new Promise((resolve) => (release = resolve));
        game.nextReply = reply(7, 'Ally', { hasLoadout: false });
        await mod.fetchLoadout({ characterId: 7, name: 'Ally' }, 'party', '', { closeGameModal: false });
        // Another tab saves a capture newer than the "no loadout" reply while this write is on its way
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(100, 7, 'Ally', NOW + 1000)] } });
        release();
        disk.setHold = null;
        await mod._partyLoadoutsSaved();

        expect(stored().owners['100'].map((entry) => entry.capturedAt)).toEqual([NOW + 1000]);
        expect(stored().removed).toEqual({ 100: { 7: NOW } });
    });

    test('a reload skips an entry older than its marker, and keeps one captured at the marker’s time', async () => {
        disk.values.set(KEY, {
            version: 1,
            owners: {
                100: [savedEntry(100, 7, 'Ally', NOW - 2 * HOUR), savedEntry(100, 8, 'Buddy', NOW - 2 * HOUR)],
            },
            removed: { 100: { 7: NOW - HOUR, 8: NOW - 2 * HOUR } },
        });
        expect(await mod.restorePartyLoadouts()).toBe(1);
        expect(mod.getLoadout(7, 'party')).toBeNull();
        expect(mod.getLoadout(8, 'party')).not.toBeNull();

        await capture(mod, 9, 'Other');
        expect(memberIds('100')).toEqual(['8', '9']);
    });

    test('a removal with nothing saved records only the marker', async () => {
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });
        expect(stored()).toEqual({ version: 1, owners: {}, removed: { 100: { 7: NOW } } });
    });

    test('another member and another character keep their saved loadouts', async () => {
        disk.values.set(KEY, {
            version: 1,
            owners: {
                100: [savedEntry(100, 7, 'Ally', NOW - HOUR), savedEntry(100, 8, 'Buddy', NOW - HOUR)],
                200: [savedEntry(200, 7, 'Ally', NOW - HOUR)],
            },
        });
        const b = await openTab();
        await b.m.restorePartyLoadouts();
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });

        // Tab B, logged in as 200, saves: its copy of 7 is 200's, which no marker covers
        game.charId = 200;
        vi.setSystemTime(NOW + 1000);
        await capture(useTab(b), 9, 'Other');
        expect(memberIds('100')).toEqual(['8']);
        expect(memberIds('200')).toEqual(['7', '9']);
        expect(b.m.getLoadout(7, 'party')?.ownerCharacterId).toBe('200');
    });

    test('a marker expires after a day and is dropped by the next save', async () => {
        await capture(mod, 8, 'Buddy');
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });
        expect(stored().removed).toEqual({ 100: { 7: NOW } });

        vi.setSystemTime(NOW + 25 * HOUR);
        await capture(mod, 9, 'Other');
        expect(stored().removed).toEqual({});
        expect(memberIds('100')).toEqual(['9']);
    });

    test.each([
        ['a string', { 100: { 7: String(NOW) } }],
        ['NaN', { 100: { 7: Number.NaN } }],
        ['a time in the future', { 100: { 7: NOW + 6 * HOUR } }],
        ['a list', [{ 7: NOW }]],
        ['a member list', { 100: [NOW] }],
        ['null members', { 100: null }],
        ['a number', 5],
    ])('a marker that is %s is ignored, never read as "remove everything"', async (_label, removed) => {
        disk.values.set(KEY, {
            version: 1,
            owners: {
                100: [savedEntry(100, 7, 'Ally', NOW - HOUR), savedEntry(100, 8, 'Buddy', NOW - HOUR)],
            },
            removed,
        });
        expect(await mod.restorePartyLoadouts()).toBe(2);
        await capture(mod, 9, 'Other');
        expect(memberIds('100')).toEqual(['7', '8', '9']);
        expect(stored().removed).toEqual({});
    });

    test('a record saved before markers existed restores and saves as before', async () => {
        disk.values.set(KEY, { version: 1, owners: { 100: [savedEntry(100, 7, 'Ally', NOW - HOUR)] } });
        expect(await mod.restorePartyLoadouts()).toBe(1);
        await capture(mod, 8, 'Buddy');
        expect(stored()).toMatchObject({ version: 1, removed: {} });
        expect(memberIds('100')).toEqual(['7', '8']);
    });

    test('markers are bounded in characters without pushing out another character’s loadouts', async () => {
        const removed = {};
        for (let owner = 1; owner <= mod.MAX_PERSISTED_OWNERS + 2; owner++) {
            removed[owner] = { 50: NOW - owner * 60_000 };
        }
        disk.values.set(KEY, { version: 1, owners: { 200: [savedEntry(200, 8, 'Buddy', NOW - HOUR)] }, removed });
        await capture(mod, 7, 'Ally', { reply: reply(7, 'Ally', { hasLoadout: false }) });

        expect(Object.keys(stored().removed)).toHaveLength(mod.MAX_PERSISTED_OWNERS);
        expect(stored().removed['100']).toEqual({ 7: NOW });
        expect(memberIds('200')).toEqual(['8']);
    });
});
