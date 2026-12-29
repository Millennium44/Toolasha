/** @vitest-environment happy-dom
 *
 * The party list in the score panel and the View Loadout window. Party shapes are `partyInfo`'s as
 * `__fixtures__/wire/party-updated.js` builds them.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildPartyUpdated } from '../../__fixtures__/wire/party-updated.js';

const game = vi.hoisted(() => ({
    charId: 100,
    partyInfo: null,
    listeners: new Map(),
    profiles: [],
    held: {},
    captureListeners: new Set(),
    modalWatchers: new Set(),
    gate: null,
}));

const bus = vi.hoisted(() => ({
    on: (type, handler) => {
        if (!game.listeners.has(type)) game.listeners.set(type, new Set());
        game.listeners.get(type).add(handler);
    },
    off: (type, handler) => game.listeners.get(type)?.delete(handler),
}));

vi.mock('../../core/config.js', () => ({ default: { COLOR_ACCENT: '#5b8def', COLOR_WARNING: '#ffa500' } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        ...bus,
        get characterData() {
            return { character: { id: game.charId, name: 'Me' }, partyInfo: game.partyInfo };
        },
        getCurrentCharacterId: () => game.charId,
        getPartyMembers: () => ({
            members: Object.values(game.partyInfo?.partySlotMap || {}).map((slot) => ({
                characterID: slot.characterID,
                characterName: game.partyInfo.sharableCharacterMap[slot.characterID].name,
            })),
        }),
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: bus }));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => null, set: async () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, classes, callback) => {
            game.modalWatchers.add(callback);
            return () => game.modalWatchers.delete(callback);
        },
    },
}));
vi.mock('../../utils/view-loadout.js', async (importOriginal) => ({
    ...(await importOriginal()),
    onLoadoutCaptured: (listener) => {
        game.captureListeners.add(listener);
        return () => game.captureListeners.delete(listener);
    },
}));
vi.mock('../combat/combat-sim-loadouts-metz.js', () => ({
    getMetzLoadouts: () => [],
    buildMetzLoadouts: () => [],
    markGroupLoadout: (loadouts) => loadouts,
}));
vi.mock('../combat/combat-sim-party-loadouts-metz.js', () => ({
    getPartyLoadout: (owner, member) => game.held[member] || null,
}));
vi.mock('../combat/combat-sim-export.js', () => ({
    getProfileList: async () => {
        if (game.gate) await game.gate;
        return game.profiles;
    },
}));

const { default: PartyExportList, PARTY_EXPORT_LIST_CLASS } = await import('./party-export-list.js');

const HOUR = 60 * 60 * 1000;
const geared = (id, name, ageMs = 2 * HOUR) => ({
    characterID: id,
    characterName: name,
    timestamp: Date.now() - ageMs,
    profile: { wearableItemMap: { '/item_locations/body': { itemHrid: '/items/robe' } } },
});
const party = (...members) => buildPartyUpdated({ members: [{ id: 100, name: 'Me' }, ...members] }).partyInfo;
const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const listenerCount = () =>
    [...game.listeners.values()].reduce((sum, set) => sum + set.size, 0) +
    game.captureListeners.size +
    game.modalWatchers.size;
const emit = (type) => {
    for (const handler of game.listeners.get(type) || []) handler({});
};
const lines = (element) => [...element.querySelectorAll('div[title]')].map((row) => row.title);

let list;
let shown;

async function mounted(viewed = null) {
    const element = document.createElement('div');
    document.body.appendChild(element);
    list.mount(element, viewed);
    await settle();
    return element;
}

beforeEach(() => {
    game.charId = 100;
    game.partyInfo = party({ id: 7, name: 'Ann', loadoutId: 55 });
    game.profiles = [geared(7, 'Ann')];
    game.held = {};
    game.gate = null;
    shown = true;
    list = new PartyExportList({ isShown: async () => shown });
    list.start();
});

afterEach(() => {
    list.stop();
    document.body.replaceChildren();
});

describe('party list states', () => {
    test('a status too long for the line goes under the name instead of being cut', async () => {
        const element = await mounted();

        for (const row of element.querySelectorAll('div[title]')) {
            const [, status] = row.children;
            expect(row.style.flexWrap).toBe('wrap');
            expect(row.style.whiteSpace).toBe('');
            expect(status.style.textOverflow).toBe('');
            expect(status.style.overflow).toBe('');
        }
        expect(element.querySelectorAll('div[title]').length).toBeGreaterThan(1);
    });

    test('draws nothing for a character who is not in a party', async () => {
        game.partyInfo = null;
        const element = await mounted();

        expect(element.style.display).toBe('none');
        expect(element.childElementCount).toBe(0);
    });

    test('one line a member, for the profile and the loadout', async () => {
        game.partyInfo = party(
            { id: 7, name: 'Ann', loadoutId: 55 },
            { id: 8, name: 'Bob', loadoutId: 0 },
            { id: 9, name: 'Cid', loadoutId: 3 },
            { id: 10, name: 'Dee', loadoutId: 4 }
        );
        game.profiles = [geared(7, 'Ann'), geared(8, 'Bob'), geared(10, 'Dee')];
        game.held = { 10: { capturedAt: Date.now() - 2 * 60_000, slotLoadoutId: 99, loadout: {} } };

        const element = await mounted();

        expect(lines(element)).toEqual([
            'Me: you, as worn now',
            'Ann: not viewed yet · 2 h old',
            'Bob: no loadout selected · 2 h old',
            'Cid: missing, left out',
            'Dee: changed since you viewed it · View Loadout, 2 min old',
        ]);
    });

    test('a slot map that does not name the member claims nothing about their loadout', async () => {
        const full = game.partyInfo;
        game.partyInfo = { ...full, partySlotMap: { 1: { characterID: 7 } } };

        expect(lines(await mounted())[1]).toBe('Ann: 2 h old');
    });

    test('the profile on screen counts as held before the cache has it', async () => {
        game.profiles = [];
        const element = await mounted(geared(7, 'Ann', 0));

        expect(lines(element)[1]).toBe('Ann: not viewed yet · 1 min old');
    });

    test('is not drawn while the chosen export reads no loadouts', async () => {
        shown = false;

        expect((await mounted()).style.display).toBe('none');
    });
});

describe('party list redraws and teardown', () => {
    test.each(['party_roster_updated', 'party_updated'])('redraws on %s, and empties on leaving', async (type) => {
        const element = await mounted();

        game.partyInfo = party({ id: 7, name: 'Ann', loadoutId: 0 });
        emit(type);
        await settle();
        expect(lines(element)[1]).toBe('Ann: no loadout selected · 2 h old');

        game.partyInfo = null;
        emit(type);
        await settle();
        expect(element.style.display).toBe('none');
        expect(element.childElementCount).toBe(0);
    });

    test('redraws when a View Loadout is captured', async () => {
        const element = await mounted();

        game.held = { 7: { capturedAt: Date.now(), slotLoadoutId: 55, loadout: {} } };
        for (const listener of game.captureListeners) listener({});
        await settle();

        expect(lines(element)[1]).toBe('Ann: View Loadout, 1 min old');
    });

    test('a character switch removes the list, and a draw still loading stays gone', async () => {
        let release;
        game.gate = new Promise((resolve) => (release = resolve));
        const element = await mounted();

        emit('character_switching');
        release();
        await settle();

        expect(element.isConnected).toBe(false);
        expect(element.childElementCount).toBe(0);
    });

    test('stop removes every list and every listener, and start listens once', async () => {
        list.start();
        const element = await mounted();
        expect(listenerCount()).toBe(5);

        list.stop();

        expect(element.isConnected).toBe(false);
        expect(listenerCount()).toBe(0);
    });

    test('adds one list under the loadout in a View Loadout window', async () => {
        const modal = document.createElement('div');
        modal.className = 'SharableProfile_modalContainer__6Q2JL';
        modal.innerHTML = `<div class="SharableProfile_modalContent__284HM">
            <div><span>Ann's Loadout</span></div>
            <div class="SharableProfile_loadoutContainer__x">gear</div>
        </div>`;
        document.body.appendChild(modal);

        for (const watcher of game.modalWatchers) watcher();
        for (const watcher of game.modalWatchers) watcher();
        await settle();

        const found = modal.querySelectorAll(`.${PARTY_EXPORT_LIST_CLASS}`);
        expect(found).toHaveLength(1);
        expect(found[0].previousElementSibling.textContent).toBe('gear');
        expect(lines(found[0])).toHaveLength(2);
    });
});
