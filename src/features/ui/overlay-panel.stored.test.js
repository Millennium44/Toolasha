/**
 * @vitest-environment happy-dom
 *
 * What the overlay does with a stored layout it could not read, or that belongs to another character.
 *
 * The worst outcome here is a player's arrangement overwritten by the starting one, so every test asks
 * what is in storage afterwards and not only what is on screen.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: new Map(), unreadable: false, hold: null }));
const game = vi.hoisted(() => ({ character: 'alice' }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        Z_HUD: 50,
        Z_FLOATING_PANEL: 1100,
        Z_POPUP: 9000,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [],
        getCurrentCharacterId: () => game.character,
        getCurrentCharacterName: () => game.character,
        getCurrentCharacterGameMode: () => 'standard',
        characterData: {},
    },
}));
vi.mock('../../core/storage.js', () => {
    const copy = (value) => JSON.parse(JSON.stringify(value));
    return {
        default: {
            // The two answers the real module gives for a read that failed: null values, or no map at all
            getMany: async (keys) => {
                if (store.hold) await store.hold;
                return new Map(
                    keys.map((key) => [
                        key,
                        !store.unreadable && store.data.has(key) ? copy(store.data.get(key)) : null,
                    ])
                );
            },
            tryGetMany: async (keys) => {
                if (store.hold) await store.hold;
                if (store.unreadable) return null;
                return new Map(
                    keys.map((key) => [
                        key,
                        store.data.has(key)
                            ? { found: true, value: copy(store.data.get(key)) }
                            : { found: false, value: null },
                    ])
                );
            },
            tryGet: async (key) =>
                store.data.has(key) ? { found: true, value: copy(store.data.get(key)) } : { found: false, value: null },
            getJSON: async (key) => (store.data.has(key) ? copy(store.data.get(key)) : null),
            set: async (key, value) => {
                store.data.set(key, copy(value));
                return true;
            },
            delete: async (key) => store.data.delete(key),
        },
    };
});
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({ registerTimeout: () => {}, registerInterval: () => {}, clearAll: () => {} }),
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
    PANEL_Z_CAP: 1199,
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: async () => {},
    saveGeometry: async () => {},
    clearGeometry: async () => {},
    allGeometry: async () => ({}),
}));
vi.mock('../../utils/floating-panel.js', () => ({
    panelHeightCap: (px) => `${px}px`,
    makeDraggable: () => () => {},
    makeResizable: () => () => {},
}));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => null }));

const { registerRow } = await import('../../utils/overlay-rows.js');
const overlayPanel = (await import('./overlay-panel.js')).default;

const ALICE = 'overlayPanelV2_alice';
const BOB = 'overlayPanelV2_bob';

/** A layout nobody would mistake for the shipped one. @returns {Object} */
const arranged = (order) => ({
    version: 2,
    visible: Object.fromEntries(order.map((key) => [key, true])),
    order,
    span: {},
    zoom: {},
    locked: false,
    open: false,
    docked: false,
});

/** The rows switched on, in order. @returns {string[]} */
const shown = () => overlayPanel.settings.order.filter((key) => overlayPanel.settings.visible[key]);

/** What a login runs: the old character's panel goes, the new one's is built */
async function login(character) {
    overlayPanel.disable();
    game.character = character;
    await overlayPanel.initialize();
}

beforeEach(async () => {
    store.data.clear();
    store.unreadable = false;
    store.hold = null;
    game.character = 'alice';
    document.body.replaceChildren();
    for (const key of ['luck', 'dps', 'gold']) {
        registerRow({ key, name: key, render: (el) => (el.textContent = key) });
    }
    overlayPanel.disable();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    overlayPanel.disable();
    vi.restoreAllMocks();
});

describe('a start-up read that failed', () => {
    test('opening the overlay afterwards leaves the stored layout alone', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.unreadable = true;
        await login('alice');

        overlayPanel.show();
        await vi.waitFor(() => expect(overlayPanel.isOpen).toBe(true));
        overlayPanel.hide();
        await Promise.resolve();

        expect(store.data.get(ALICE).order).toEqual(['gold', 'dps']);
    });

    test('opening once storage answers again brings the layout back, and edits save', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.unreadable = true;
        await login('alice');
        store.unreadable = false;

        overlayPanel.show();
        await vi.waitFor(() => expect(overlayPanel.isOpen).toBe(true));

        expect(shown()).toEqual(['gold', 'dps']);
        expect(store.data.get(ALICE).open).toBe(true);
        expect(store.data.get(ALICE).order.slice(0, 2)).toEqual(['gold', 'dps']);
    });

    test('the last character’s applied layout name does not stay for Update to save over', async () => {
        store.data.set('overlayAppliedLayout_alice', 'Dungeon');
        await login('alice');
        expect(overlayPanel.appliedLayout).toBe('Dungeon');

        store.unreadable = true;
        await login('bob');
        expect(overlayPanel.appliedLayout).toBeNull();
    });

    test('a character with nothing stored still starts with the dashboard, and it saves', async () => {
        await login('alice');
        overlayPanel.show();
        expect(overlayPanel.isOpen).toBe(true);
        expect(store.data.get(ALICE).open).toBe(true);
    });
});

describe('the overlay opened while its layout is still loading', () => {
    test('it waits for the layout rather than saving the starting one over it', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        let release;
        store.hold = new Promise((resolve) => (release = resolve));

        const starting = login('alice');
        overlayPanel.show();
        expect(store.data.get(ALICE).order).toEqual(['gold', 'dps']);

        release();
        await starting;
        await vi.waitFor(() => expect(overlayPanel.isOpen).toBe(true));
        expect(shown()).toEqual(['gold', 'dps']);
        expect(store.data.get(ALICE).order.slice(0, 2)).toEqual(['gold', 'dps']);
    });

    test('a read overtaken by a character switch does not land on the new character', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), open: true });
        store.data.set(BOB, arranged(['luck']));
        let release;
        store.hold = new Promise((resolve) => (release = resolve));
        const first = login('alice');
        store.hold = null;
        await login('bob');

        release();
        await first;

        expect(shown()).toEqual(['luck']);
        expect(overlayPanel.isOpen).toBe(false);
        expect(store.data.get(BOB).order).toEqual(['luck']);
    });
});

describe('a character switch', () => {
    test('Undo does not put the other character’s tiles on this one', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.data.set(BOB, arranged(['luck']));
        await login('alice');
        overlayPanel.show();
        overlayPanel._resetTiles();
        expect(overlayPanel.undoState).not.toBeNull();

        await login('bob');
        overlayPanel.show();
        overlayPanel.openPicker();
        const undo = [...overlayPanel.pickerEl.querySelectorAll('button')].find((b) => /^Undo/.test(b.textContent));
        undo?.click();

        expect(shown()).toEqual(['luck']);
        expect(store.data.get(BOB).order[0]).toBe('luck');
        expect(undo).toBeUndefined();
    });
});
