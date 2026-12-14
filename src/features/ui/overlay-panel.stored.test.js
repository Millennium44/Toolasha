/**
 * @vitest-environment happy-dom
 *
 * What the overlay does with a stored layout it could not read, or that belongs to another character.
 *
 * The worst outcome here is a player's arrangement overwritten by the starting one, so every test asks
 * what is in storage afterwards and not only what is on screen.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({
    data: new Map(),
    unreadable: false,
    hold: null,
    holdLayouts: null,
    debounce: false,
    refuseWrites: false,
    queued: new Map(),
}));
const game = vi.hoisted(() => ({ character: 'alice', on: true, actions: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => game.on,
        getSettingValue: (_key, fallback) => fallback,
        Z_HUD: 50,
        Z_FLOATING_PANEL: 1100,
        Z_POPUP: 9000,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.actions,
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
            tryGet: async (key) => {
                if (store.holdLayouts && key === 'overlayLayouts') await store.holdLayouts;
                if (store.unreadable) return null;
                return store.data.has(key)
                    ? { found: true, value: copy(store.data.get(key)) }
                    : { found: false, value: null };
            },
            getJSON: async (key) => (store.data.has(key) ? copy(store.data.get(key)) : null),
            set: async (key, value, _storeName, immediate = false, { onLanded } = {}) => {
                const land = () => {
                    store.data.set(key, copy(value));
                    onLanded?.();
                };
                if (!store.debounce && !store.refuseWrites) {
                    land();
                    return true;
                }
                // As the real one: a queued write is not in what `tryGetMany` reads, a newer write of the key takes
                // its place, and only one that was queued is tried again after it failed
                store.queued.delete(key);
                if (immediate && store.refuseWrites) return false;
                if (immediate) land();
                else store.queued.set(key, land);
                return immediate || (store.refuseWrites ? false : new Promise(() => {}));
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
    clearSize: async () => {},
    allGeometry: async () => ({}),
}));
vi.mock('../../utils/floating-panel.js', () => ({
    panelHeightCap: (px) => `${px}px`,
    makeDraggable: () => () => {},
    makeResizable: () => () => {},
}));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => null }));

const { registerRow } = await import('../../utils/overlay-rows.js');
const { toOPanelConfig } = await import('../../utils/opanel-config.js');
const { SWITCH_STABILITY_MS } = await import('./overlay-layouts.js');
const { registeredCommands } = await import('../../utils/command-registry.js');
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
    store.debounce = false;
    store.refuseWrites = false;
    store.holdLayouts = null;
    store.queued.clear();
    game.character = 'alice';
    game.on = true;
    game.actions = [];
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

    test('the panel says so while its changes are not kept, and not after a read that worked', async () => {
        const notice = () => overlayPanel.panel.textContent.includes('could not be read. Changes are not kept');
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.unreadable = true;
        await login('alice');
        overlayPanel.show();
        await vi.waitFor(() => expect(overlayPanel.isOpen).toBe(true));
        expect(notice()).toBe(true);

        overlayPanel.hide();
        store.unreadable = false;
        overlayPanel.show();
        await vi.waitFor(() => expect(overlayPanel.isOpen).toBe(true));
        expect(notice()).toBe(false);
        expect(shown()).toEqual(['gold', 'dps']);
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

/** Press the overlay's button and wait for the panel */
async function press() {
    overlayPanel.toggle();
    await vi.waitFor(() => expect(overlayPanel.isOpen).toBe(true));
}

/** Hold every read until the returned function is called. @returns {Function} */
function holdReads() {
    let release;
    store.hold = new Promise((resolve) => (release = resolve));
    return () => {
        store.hold = null;
        release();
    };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the overlay pressed while the feature is not started', () => {
    test('with the setting off since the page loaded, it opens the stored layout and saves', async () => {
        vi.resetModules();
        const fresh = (await import('./overlay-panel.js')).default;
        store.data.set(ALICE, arranged(['gold', 'dps']));
        game.on = false;
        await fresh.initialize();

        fresh.toggle();
        await vi.waitFor(() => expect(fresh.isOpen).toBe(true));

        expect(store.data.get(ALICE).order.slice(0, 2)).toEqual(['gold', 'dps']);
        expect(store.data.get(ALICE).visible).toEqual({ gold: true, dps: true });
        fresh._stepTextScale(10);
        expect(store.data.get(ALICE).textScale).toBe(110);
        fresh.disable();
    });

    test('between two characters it opens the arriving one’s layout, and start-up keeps it open', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.data.set(BOB, arranged(['luck']));
        await login('alice');

        overlayPanel.disable();
        game.character = 'bob';
        await press();
        expect(shown()).toEqual(['luck']);
        await overlayPanel.initialize();

        expect(overlayPanel.isOpen).toBe(true);
        expect(shown()).toEqual(['luck']);
        expect(store.data.get(BOB).visible).toEqual({ luck: true });
        expect(store.data.get(ALICE).visible).toEqual({ gold: true, dps: true });
    });

    test('pressed before the character has changed, the departing one’s panel does not stay', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.data.set(BOB, arranged(['luck']));
        await login('alice');

        overlayPanel.disable();
        await press();
        game.character = 'bob';
        overlayPanel._stepTextScale(10);
        expect(store.data.get(BOB)).toEqual(arranged(['luck']));
        await overlayPanel.initialize();

        expect(overlayPanel.isOpen).toBe(false);
        expect(document.querySelectorAll('#toolasha-overlay-panel')).toHaveLength(0);
        expect(shown()).toEqual(['luck']);
    });

    test('a press whose read the start-up takes over still opens, once', async () => {
        store.data.set(BOB, arranged(['luck']));
        await login('alice');
        overlayPanel.disable();
        game.character = 'bob';
        const release = holdReads();
        overlayPanel.toggle();
        const starting = overlayPanel.initialize();
        release();
        await starting;
        await settle();

        expect(document.querySelectorAll('#toolasha-overlay-panel')).toHaveLength(1);
        expect(shown()).toEqual(['luck']);
    });

    test('a layout from the palette is applied to the stored settings, not over them', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), autoSwitchLayout: true });
        await login('alice');
        overlayPanel.disable();
        game.on = false;

        expect(await overlayPanel.applyNamedLayout('Combat')).toBe(true);

        // What a layout does not carry is the player's, and is still there
        expect(store.data.get(ALICE).autoSwitchLayout).toBe(true);

        store.data.set(ALICE, arranged(['gold', 'dps']));
        overlayPanel.disable();
        store.unreadable = true;
        expect(await overlayPanel.applyNamedLayout('Combat')).toBe(false);
        expect(store.data.get(ALICE)).toEqual(arranged(['gold', 'dps']));
    });

    test('an edit still queued when the setting goes off is there at the next open', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), textScale: 100 });
        await login('alice');
        await press();
        store.debounce = true;
        overlayPanel._stepTextScale(10);
        overlayPanel.disable();

        await press();

        expect(overlayPanel.settings.textScale).toBe(110);
    });

    test('a panel opened with the setting off goes when the character does', async () => {
        vi.useFakeTimers();
        try {
            store.data.set(ALICE, arranged(['gold', 'dps']));
            game.on = false;
            overlayPanel.toggle();
            await vi.advanceTimersByTimeAsync(10);
            expect(overlayPanel.isOpen).toBe(true);

            game.character = 'bob';
            await vi.advanceTimersByTimeAsync(5000);

            expect(overlayPanel.isOpen).toBe(false);
            expect(store.data.has(BOB)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('during the start-up read', () => {
    test('turning the setting off leaves no panel and no command', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), open: true });
        const release = holdReads();
        const starting = login('alice');
        overlayPanel.disable();
        release();
        await starting;

        expect(overlayPanel.isOpen).toBe(false);
        expect(registeredCommands().map((command) => command.name)).not.toContain('Overlay');
    });

    test('a layout picked from the palette is applied once the read is in', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        const release = holdReads();
        const starting = login('alice');
        const applied = overlayPanel.applyNamedLayout('Combat');
        await settle();
        release();
        await starting;

        expect(await applied).toBe(true);
        expect(overlayPanel.appliedLayout).toBe('Combat');
        expect(shown()).not.toEqual(['gold', 'dps']);
        expect(store.data.get(ALICE).visible.gold).toBeFalsy();
    });
});

test('auto-switch asks again for saved layouts it could not read, instead of taking the preset', async () => {
    const clock = vi.spyOn(Date, 'now');
    const start = 1_700_000_000_000;
    clock.mockReturnValue(start);
    store.data.set(ALICE, {
        ...arranged(['gold', 'dps']),
        locked: true,
        autoSwitchLayout: true,
        layoutActivity: { Mine: 'combat' },
    });
    store.data.set('overlayLayouts', { Mine: { savedAt: 1, file: toOPanelConfig(arranged(['luck']), null) } });
    vi.resetModules();
    const fresh = (await import('./overlay-panel.js')).default;
    const tick = async (ms) => {
        clock.mockReturnValue(start + ms);
        await fresh._followActivity();
    };
    game.actions = [{ actionHrid: '/actions/combat/fly', isDone: false }];
    await fresh.initialize();

    store.unreadable = true;
    await tick(0);
    await tick(SWITCH_STABILITY_MS);
    await tick(2 * SWITCH_STABILITY_MS);
    expect(fresh.appliedLayout).toBeNull();

    store.unreadable = false;
    await tick(4 * SWITCH_STABILITY_MS);
    await tick(5 * SWITCH_STABILITY_MS);
    expect(fresh.appliedLayout).toBe('Mine');
    fresh.disable();
});

describe('an edit still queued when the overlay stops', () => {
    /** Let storage write what it has queued */
    const landQueued = () => {
        for (const land of store.queued.values()) land();
        store.queued.clear();
    };

    test('is never written under the next character’s key', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), textScale: 100 });
        store.data.set(BOB, arranged(['luck']));
        game.on = false;
        await press();
        store.debounce = true;
        overlayPanel._stepTextScale(10);

        game.character = 'bob';
        game.on = true;
        await overlayPanel.initialize();
        overlayPanel.disable();
        await settle();
        landQueued();

        expect(store.data.get(BOB)).toEqual(arranged(['luck']));
        expect(store.data.get(ALICE).textScale).toBe(110);
    });

    test('the arriving character’s layout is not read into the departing one’s record', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.data.set(BOB, arranged(['luck']));
        await login('alice');
        await press();
        store.debounce = true;
        overlayPanel._stepTextScale(10);
        overlayPanel.disable();
        store.debounce = false;
        const release = holdReads();
        overlayPanel.toggle();
        game.character = 'bob';
        release();
        await settle();
        game.character = 'alice';
        overlayPanel._stepTextScale(10);
        landQueued();

        expect(store.data.get(ALICE).visible).toEqual({ gold: true, dps: true });
        expect(store.data.get(BOB)).toEqual(arranged(['luck']));
    });

    test('survives storage refusing writes as it stops', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), textScale: 100 });
        await login('alice');
        await press();
        store.debounce = true;
        overlayPanel._stepTextScale(10);
        store.refuseWrites = true;
        overlayPanel.disable();
        await settle();
        store.refuseWrites = false;

        await press();
        expect(overlayPanel.settings.textScale).toBe(110);
        landQueued();
        expect(store.data.get(ALICE).textScale).toBe(110);
    });

    test('once landed it no longer stands in for what is stored', async () => {
        store.data.set(ALICE, { ...arranged(['gold', 'dps']), textScale: 100 });
        await login('alice');
        await press();
        store.refuseWrites = true;
        overlayPanel._stepTextScale(10);
        await settle();
        store.refuseWrites = false;
        landQueued();
        // Another tab of the same character, later
        store.data.set(ALICE, { ...arranged(['luck']), textScale: 90 });

        await login('alice');
        expect(overlayPanel.settings.textScale).toBe(90);
    });
});

describe('a layout picked while its file is being read', () => {
    /** Pick Combat, do something while the layouts are read, and let them in */
    async function pickDuring(between) {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.data.set(BOB, arranged(['luck']));
        await login('alice');
        let release;
        store.holdLayouts = new Promise((resolve) => (release = resolve));
        const picked = overlayPanel.applyNamedLayout('Combat');
        await settle();
        await between();
        release();
        return picked;
    }

    test('is refused when the overlay stopped meanwhile', async () => {
        expect(await pickDuring(() => overlayPanel.disable())).toBe(false);
        expect(store.data.get(ALICE)).toEqual(arranged(['gold', 'dps']));
    });

    test('does not land on the arriving character', async () => {
        expect(await pickDuring(() => login('bob'))).toBe(false);
        expect(shown()).toEqual(['luck']);
        expect(store.data.get(BOB)).toEqual(arranged(['luck']));
    });
});

describe('a layout picked while the saved one cannot be read', () => {
    const toasts = () => document.getElementById('toolasha-toasts')?.textContent || '';

    test('says the saved layout was left untouched, and writes nothing', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.unreadable = true;
        await login('alice');

        expect(await overlayPanel.applyNamedLayout('Combat')).toBe(false);

        expect(toasts()).toContain('could not be read, so it was left untouched');
        expect(store.data.get(ALICE)).toEqual(arranged(['gold', 'dps']));
    });

    test('an automatic switch stays quiet', async () => {
        store.data.set(ALICE, arranged(['gold', 'dps']));
        store.unreadable = true;
        await login('alice');

        expect(await overlayPanel.applyNamedLayout('Combat', { byHand: false })).toBe(false);

        expect(toasts()).toBe('');
    });
});
