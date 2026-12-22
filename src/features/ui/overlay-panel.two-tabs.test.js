/**
 * @vitest-environment happy-dom
 *
 * Two tabs on one character, each holding its own copy of the overlay layout.
 *
 * The worst outcome is a row, an option or an arrangement one tab saved being undone by the other's next save, so
 * every test asks what is in storage once both have written.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({
    data: new Map(),
    /** Which tab is writing: each has its own queue, as two pages do */
    tab: 'a',
    debounce: false,
    refuseWrites: false,
    /** `tab|key` → lands the queued write */
    queued: new Map(),
    dialog: null,
}));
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
    const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
    const read = (key) =>
        store.data.has(key) ? { found: true, value: copy(store.data.get(key)) } : { found: false, value: null };
    return {
        default: {
            tryGetMany: async (keys) => new Map(keys.map((key) => [key, read(key)])),
            tryGet: async (key) => read(key),
            getJSON: async (key) => read(key).value,
            get: async (key) => read(key).value,
            // As the real one: the fold runs against what is stored when the write lands, and in a tab's queue the
            // newest write of a key stands for the older ones. No fold here swallows a throw: a test should see it
            set: async (key, value, _storeName, _immediate = false, { fold, onLanded, retry } = {}) => {
                const land = () => {
                    store.data.set(key, copy(fold ? fold(copy(store.data.get(key)), value) : value));
                    onLanded?.();
                };
                if (store.refuseWrites) {
                    // No connection to be had: only a `retry` write is kept, to go out when there is one
                    if (retry && fold) store.queued.set(`${store.tab}|${key}`, land);
                    return false;
                }
                if (!store.debounce) {
                    land();
                    return true;
                }
                store.queued.set(`${store.tab}|${key}`, land);
                return new Promise(() => {});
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
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => store.dialog }));

const { registerRow } = await import('../../utils/overlay-rows.js');
const { toOPanelConfig } = await import('../../utils/opanel-config.js');
const { presetSpans } = await import('./overlay-layouts.js');
const shared = (await import('./overlay-panel.js')).default;

const ALICE = 'overlayPanelV2_alice';
const BOB = 'overlayPanelV2_bob';
const ROWS = ['r1', 'r2', 'r3', 'r4', 'r5'];

/** A saved layout with every test row on. @returns {Object} */
const arranged = (extra = {}) => ({
    version: 2,
    columns: 2,
    visible: Object.fromEntries(ROWS.map((key) => [key, true])),
    order: [...ROWS],
    span: { r1: 2 },
    zoom: {},
    locked: false,
    open: true,
    docked: false,
    ...extra,
});

const tabs = [];

/** Open the page once more on the current character. @returns {Promise<Object>} That tab's overlay, picker up */
async function openTab(name) {
    const tab = new shared.constructor();
    const write = tab._writeOverlayRecord;
    tab._writeOverlayRecord = (...args) => {
        store.tab = name;
        return write.apply(tab, args);
    };
    tabs.push(tab);
    await tab.initialize();
    if (!tab.isOpen) tab.show();
    tab.openPicker();
    return tab;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const stored = (key = ALICE) => store.data.get(key);
const chip = (tab, key) => {
    const found = () => tab.pickerEl.querySelector(`[data-overlay-row-chip="${key}"]`);
    for (const header of tab.pickerEl.querySelectorAll('[data-overlay-group-header][aria-expanded="false"]')) {
        if (!found()) header.click();
    }
    return found();
};
const flip = (box) => {
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change'));
};
const toggleRow = (tab, key) => flip(chip(tab, key).querySelector('input'));
const later = (tab, key) => chip(tab, key).querySelectorAll('button')[1].click();
const option = (tab, label) =>
    flip([...tab.pickerEl.querySelectorAll('label')].find((el) => el.textContent === label).querySelector('input'));
const button = (tab, text) => [...tab.pickerEl.querySelectorAll('button')].find((el) => el.textContent === text);
/** Test rows in stored order, whatever else the build registers */
const order = (key = ALICE) => stored(key).order.filter((row) => ROWS.includes(row));
const land = (name) => {
    for (const [id, write] of [...store.queued]) {
        if (!id.startsWith(`${name}|`)) continue;
        store.queued.delete(id);
        write();
    }
};

beforeEach(() => {
    store.data.clear();
    store.queued.clear();
    store.debounce = false;
    store.refuseWrites = false;
    store.dialog = null;
    game.character = 'alice';
    document.body.replaceChildren();
    for (const key of ROWS) registerRow({ key, name: key, render: (el) => (el.textContent = key) });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    for (const tab of tabs.splice(0)) tab.disable();
    vi.restoreAllMocks();
});

describe('two tabs saving the same character’s overlay', () => {
    test('different rows switched off are both off, and stay so on the next saves', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');

        toggleRow(a, 'r1');
        toggleRow(b, 'r3');
        expect(stored().visible).toMatchObject({ r1: false, r3: false, r2: true });
        // Neither tab holds the other's change; that must not read as having taken it back
        toggleRow(a, 'r4');
        toggleRow(b, 'r5');
        expect(stored().visible).toMatchObject({ r1: false, r3: false, r4: false, r5: false, r2: true });
    });

    test('the same row: the later press wins', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');

        toggleRow(a, 'r1');
        toggleRow(b, 'r1');
        toggleRow(b, 'r1');

        expect(stored().visible.r1).toBe(true);
    });

    test('an option set in one and a row hidden in the other are both kept', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');

        option(b, 'Luck: only you');
        toggleRow(a, 'r2');

        expect(stored().luckOnlyPlayer).toBe(true);
        expect(stored().visible.r2).toBe(false);
    });

    test('a row moved in each tab: both moves hold, each row listed once', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');

        later(a, 'r1');
        later(b, 'r4');

        expect(order()).toEqual(['r2', 'r1', 'r3', 'r5', 'r4']);
        later(a, 'r1');
        expect(order()).toEqual(['r2', 'r3', 'r1', 'r5', 'r4']);
        expect(new Set(stored().order).size).toBe(stored().order.length);
    });

    test('a move keeps a row only the store knows, and lands right over a short stored order', async () => {
        store.data.set(ALICE, arranged({ order: ['r1'] }));
        const a = await openTab('a');
        const before = a.settings.order.filter((key) => ROWS.includes(key));
        store.data.set(ALICE, arranged({ order: ['retired', 'r1'] }));

        later(a, 'r2');

        const wanted = [...before];
        const at = wanted.indexOf('r2');
        [wanted[at], wanted[at + 1]] = [wanted[at + 1], wanted[at]];
        expect(order()).toEqual(wanted);
        expect(stored().order).toContain('retired');
    });

    test('two edits in one wait, with the other tab writing in between', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');
        store.debounce = true;

        toggleRow(a, 'r1');
        toggleRow(b, 'r3');
        land('b');
        toggleRow(a, 'r2');
        land('a');

        expect(stored().visible).toMatchObject({ r1: false, r3: false, r2: false, r4: true });
    });

    test('a row and a field this build does not know pass through', async () => {
        store.data.set(ALICE, arranged({ future: { x: [1, 2] } }));
        const a = await openTab('a');
        store.data.set(
            ALICE,
            arranged({ future: { x: [3] }, newer: 7, visible: { ...arranged().visible, odd: true } })
        );

        toggleRow(a, 'r1');

        expect(stored()).toMatchObject({ future: { x: [3] }, newer: 7 });
        expect(stored().visible).toMatchObject({ odd: true, r1: false });
    });

    test('a held column count is saved with its pin', async () => {
        store.data.set(ALICE, arranged({ columns: 2, columnsPinned: true }));
        const a = await openTab('a');
        const b = await openTab('b');

        button(b, 'Auto').click();
        a._stepColumns(1);

        expect(stored()).toMatchObject({ columns: 3, columnsPinned: true });
    });

    test('the open tab keeps what it shows, and the next load brings both changes', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');
        toggleRow(a, 'r1');
        toggleRow(b, 'r3');

        expect(b.settings.visible.r1).toBe(true);
        const c = await openTab('c');
        expect(c.settings.visible).toMatchObject({ r1: false, r3: false });
    });
});

describe('a Reset, a layout applied and Undo beside another tab', () => {
    test('Reset layout replaces the arrangement; options and rows switched in the other tab stay', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');
        option(b, 'Luck: only you');
        toggleRow(b, 'r3');
        b.settings.zoom = { r2: 130 };
        b._save();
        expect(stored().zoom).toEqual({ r2: 130 });

        store.dialog = 'reset';
        button(a, 'Reset layout').click();
        await settle();

        expect(stored().zoom).toEqual({});
        expect(stored().luckOnlyPlayer).toBe(true);
        expect(stored().visible.r3).toBe(false);

        // And an edit made on the old arrangement goes into the reset one, not over it
        toggleRow(b, 'r2');
        expect(stored().zoom).toEqual({});
        expect(stored().visible).toMatchObject({ r2: false, r3: false });
    });

    test('a saved layout sets exactly its own rows, and leaves the luck option alone', async () => {
        store.data.set(ALICE, arranged({ visible: { r1: true, r2: false, r3: false, r4: false, r5: false } }));
        store.data.set('overlayLayouts', {
            Mine: { savedAt: 1, file: toOPanelConfig({ ...stored(), order: ['r2', 'r1'] }) },
        });
        const a = await openTab('a');
        const b = await openTab('b');
        toggleRow(b, 'r3');
        option(b, 'Expected: only you');

        expect(await a.applyNamedLayout('Mine')).toBe(true);

        // Off in the layout, though this tab saw no change: it was already off here
        expect(stored().visible).toEqual({ r1: true, r2: false, r3: false, r4: false, r5: false });
        expect(stored().order).toEqual(['r2', 'r1']);
        expect(stored().expectedOnlyPlayer).toBe(true);
    });

    test('Undo after a tile reset gives the rows and their order back, keeping a later change elsewhere', async () => {
        store.data.set(ALICE, arranged({ order: ['r5', 'r3', 'r1', 'r2', 'r4'] }));
        const a = await openTab('a');
        const b = await openTab('b');
        a._resetTiles();
        expect(stored().visible.r5).toBe(false);
        option(b, 'Luck: only numbers');

        button(a, 'Undo tile reset').click();

        expect(order()).toEqual(['r5', 'r3', 'r1', 'r2', 'r4']);
        expect(stored().visible).toMatchObject({ r5: true, r1: true });
        expect(stored().luckOnlyNumbers).toBe(true);
    });
});

describe('writes that do not land', () => {
    test('a refused save goes out with the next edit, over what the other tab saved', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');

        store.refuseWrites = true;
        toggleRow(a, 'r1');
        later(a, 'r2');
        await settle();
        store.refuseWrites = false;
        toggleRow(b, 'r3');
        toggleRow(a, 'r5');

        expect(stored().visible).toMatchObject({ r1: false, r3: false, r5: false, r2: true });
        expect(order()).toEqual(['r1', 'r3', 'r2', 'r4', 'r5']);
    });

    test('a change made with no connection goes out by itself, with no further edit', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');

        store.refuseWrites = true;
        toggleRow(a, 'r1');
        await settle();
        expect(stored().visible.r1).toBe(true);
        store.refuseWrites = false;
        land('a');
        expect(stored().visible).toMatchObject({ r1: false, r2: true });
    });

    test('a refused Reset is still a reset when the next edit carries it', async () => {
        store.data.set(ALICE, arranged({ zoom: { r1: 120 } }));
        const a = await openTab('a');

        store.refuseWrites = true;
        store.dialog = 'reset';
        await a._resetLayout();
        store.refuseWrites = false;
        toggleRow(a, 'r3');

        expect(stored().zoom).toEqual({});
        expect(stored().visible.r3).toBe(false);
    });

    test('an edit that landed is not written again over the other tab’s later choice', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');
        toggleRow(a, 'r1');
        toggleRow(b, 'r1');
        toggleRow(b, 'r1');
        expect(stored().visible.r1).toBe(true);

        toggleRow(a, 'r3');

        expect(stored().visible).toMatchObject({ r1: true, r3: false });
    });

    test('a character switch with a save in flight: each record gets only its own', async () => {
        store.data.set(ALICE, arranged());
        store.data.set(BOB, arranged({ order: ['r5', 'r1'] }));
        const a = await openTab('a');
        store.debounce = true;
        toggleRow(a, 'r1');

        a.disable();
        game.character = 'bob';
        await a.initialize();
        a.openPicker();
        toggleRow(a, 'r2');
        land('a');

        expect(stored(ALICE).visible).toMatchObject({ r1: false, r2: true });
        expect(stored(BOB).visible).toMatchObject({ r1: true, r2: false });
        expect(stored(BOB).order).toEqual(['r5', 'r1']);
    });

    test('coming back before the save lands shows it, with the other tab’s change beside it', async () => {
        store.data.set(ALICE, arranged());
        const a = await openTab('a');
        const b = await openTab('b');
        store.debounce = true;
        toggleRow(a, 'r1');
        toggleRow(b, 'r3');
        land('b');

        a.disable();
        await a.initialize();

        expect(a.settings.visible).toMatchObject({ r1: false, r3: false });
        a._stepTextScale(10);
        land('a');
        expect(stored().visible).toMatchObject({ r1: false, r3: false });
    });
});

describe('a fresh character', () => {
    test('the first save stores the whole layout, and a second fresh tab only adds to it', async () => {
        store.debounce = true;
        const a = await openTab('a');
        const b = await openTab('b');
        expect(stored()).toBeUndefined();
        toggleRow(a, 'r1');
        toggleRow(b, 'r3');
        land('a');
        expect(stored()).toMatchObject({ version: 2, curatedDefaults: true, docked: true, open: true });
        expect(stored().order.length).toBeGreaterThan(ROWS.length);
        land('b');

        expect(stored().visible).toMatchObject({ r1: true, r3: true, r2: false });
    });
});

describe('widths fitted to one screen', () => {
    /** Give the panel a width a preset is re-fitted for */
    async function refit(tab, columns) {
        tab.appliedLayout = 'Dashboard';
        tab.columns = columns;
        await tab._refitPreset(columns);
    }

    /** Widths by row, in one order. @returns {string} */
    const widths = (span) => JSON.stringify(Object.entries(span).sort());

    test('are saved with the next change', async () => {
        const a = await openTab('a');
        a._save();
        const start = widths(stored().span);
        await refit(a, 6);
        toggleRow(a, 'r1');

        expect(widths(stored().span)).not.toBe(start);
        expect(widths(stored().span)).toBe(widths(presetSpans('Dashboard', 6)));
    });

    test('leave every width alone once the other tab chose one', async () => {
        const a = await openTab('a');
        const b = await openTab('b');
        await refit(a, 6);

        b.settings.span = { ...b.settings.span, [Object.keys(b.settings.span)[0]]: 7 };
        b._save();
        const chosen = widths(stored().span);
        toggleRow(a, 'r1');

        expect(widths(stored().span)).toBe(chosen);
        expect(stored().visible.r1).toBe(a.settings.visible.r1);
    });

    test('of two tabs at different counts are never stored as a mix, which nothing would fit again', async () => {
        const fits = new Set(Array.from({ length: 12 }, (_, at) => widths(presetSpans('Dashboard', at + 1))));
        for (const [one, other] of [
            [3, 6],
            [6, 3],
            [6, 8],
            [5, 3],
            [7, 10],
        ]) {
            store.data.clear();
            const a = await openTab('a');
            const b = await openTab('b');
            await refit(a, one);
            await refit(b, other);
            a.hide();
            b.hide();
            expect(fits.has(widths(stored().span)), `${one} beside ${other}`).toBe(true);
        }
    });

    test('do not touch a layout of their own the other tab applied', async () => {
        const a = await openTab('a');
        const b = await openTab('b');
        const span = { ...b.settings.span, [Object.keys(b.settings.span)[0]]: 5 };
        store.data.set('overlayLayouts', {
            Mine: { savedAt: 1, file: toOPanelConfig({ ...structuredClone(b.settings), span }) },
        });
        await refit(a, 6);
        expect(await b.applyNamedLayout('Mine')).toBe(true);
        const mine = widths(stored().span);

        a.hide();

        expect(widths(stored().span)).toBe(mine);
    });

    test('fitted twice around a refused write, and a width set by hand on top, all arrive', async () => {
        const a = await openTab('a');
        a._save();
        store.refuseWrites = true;
        await refit(a, 6);
        a._save();
        await refit(a, 3);
        expect(widths(a.settings.span)).toBe(widths(presetSpans('Dashboard', 3)));
        a._save();
        store.refuseWrites = false;
        const row = Object.keys(a.settings.span)[0];
        a.settings.span = { ...a.settings.span, [row]: 9 };
        a._save();

        expect(widths(stored().span)).toBe(widths({ ...presetSpans('Dashboard', 3), [row]: 9 }));
    });
});
