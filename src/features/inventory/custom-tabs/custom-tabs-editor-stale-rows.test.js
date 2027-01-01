/**
 * @vitest-environment happy-dom
 *
 * The tab editor's rows used to act on the index they were drawn at. A sync pull or a loadout sync can change the
 * tab while the editor stays open, and then × removed whichever item had moved into that position.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        storeFor,
        reset() {
            stores.clear();
        },
        get: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        tryGet: vi.fn(async (key, store = 'settings') => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, store = 'settings') => {
            storeFor(store).set(key, structuredClone(value));
            return true;
        }),
        delete: vi.fn(async () => true),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
    };
});

const dm = vi.hoisted(() => {
    const listeners = new Map();
    return {
        charId: 'char1',
        characterItems: [],
        settings: {},
        getInventory: () => dm.characterItems,
        getCurrentCharacterId: () => dm.charId,
        getCurrentCharacterName: () => null,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({}),
        getItemDetails: () => null,
        on: (event, fn) => {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
        },
        off: (event, fn) => listeners.get(event)?.delete(fn),
        listeners,
    };
});

const loadoutSnapshotMock = vi.hoisted(() => ({
    snapshots: {},
    onUpdate: vi.fn(),
    offUpdate: vi.fn(),
    updateEnhancementLevel: vi.fn(),
}));

vi.mock('../../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../../core/data-manager.js', () => ({ default: dm }));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: (key) => dm.settings[key] === true,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: { onModeChange: () => () => {} } }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: { currentInventoryElem: null, onRepriced: () => () => {}, renderAllBadges: vi.fn(async () => {}) },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({ default: loadoutSnapshotMock }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async (id) => id,
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { setRules } = await import('./custom-tabs-rules.js');
const { marksOf, picksShown } = await import('./custom-tabs-data.js');

const SWORD = '/items/sword';
const SHIELD = '/items/shield';
const HAT = '/items/hat';
const LB = '__linebreak__';

/** A tab holding the sword (bound to the Boss loadout), the shield and the hat */
function storedConfig(items = [`${SWORD}+5`, SHIELD, HAT]) {
    return {
        version: 1,
        selectedTabId: null,
        tabs: [
            {
                id: 'gear',
                name: 'Gear',
                children: [],
                items,
                loadoutBindings: { Boss: [`${SWORD}+5`, SHIELD] },
                updatedAt: Date.now(),
            },
        ],
    };
}

let ui;
let list;

/** The editor's row for an entry, by its label */
const rowFor = (label) =>
    [...list.querySelectorAll('.toolasha-ct-assigned-item')].find((row) => row.textContent.includes(label));

async function start(items) {
    storageMock.storeFor('settings').set('char1_inventoryTabs_config', storedConfig(items));
    ui = new CustomTabsUI();
    await ui.initialize();
    list = document.createElement('div');
    document.body.appendChild(list);
    ui._renderAssignedItems(list, 'gear');
}

/** The loadout drops the sword while the editor is open: the bound sync takes it out of the tab, no redraw */
function loadoutDropsSword() {
    loadoutSnapshotMock.snapshots.s1.equipment = [{ itemHrid: SHIELD, enhancementLevel: 0 }];
    ui._onLoadoutSnapshotUpdate();
    expect(ui._config.tabs[0].items).not.toContain(`${SWORD}+5`);
}

beforeEach(() => {
    storageMock.reset();
    dm.listeners.clear();
    dm.charId = 'char1';
    dm.getItemDetails = (hrid) => ({ name: hrid.replace('/items/', '') });
    loadoutSnapshotMock.snapshots = {
        s1: {
            name: 'Boss',
            useExactEnhancement: false,
            equipment: [
                { itemHrid: SWORD, enhancementLevel: 5 },
                { itemHrid: SHIELD, enhancementLevel: 0 },
            ],
        },
    };
});

afterEach(() => {
    ui?.cleanup();
    ui = null;
    list?.remove();
    list = null;
    loadoutSnapshotMock.snapshots = {};
});

describe('an open tab editor whose tab changed under it', () => {
    test('× removes the row it is on, not the item now at its old position', async () => {
        await start();
        loadoutDropsSword();

        rowFor('shield').querySelector('button[title="Remove"]').click();

        expect(ui._config.tabs[0].items).toEqual([HAT]);
    });

    test('× on a row whose item already left the tab removes nothing else', async () => {
        await start();
        loadoutDropsSword();

        rowFor('sword').querySelector('button[title="Remove"]').click();

        expect(ui._config.tabs[0].items).toEqual([SHIELD, HAT]);
        // Redrawn as the tab stands
        expect(rowFor('sword')).toBeUndefined();
    });

    test('move to top and to bottom move the row they are on', async () => {
        await start([`${SWORD}+5`, SHIELD, HAT, '/items/cap']);
        loadoutDropsSword();
        expect(ui._config.tabs[0].items).toEqual([SHIELD, HAT, '/items/cap']);

        // Drawn before the sync, the hat row's bottom button aimed at index 3, past the shortened list
        rowFor('hat').querySelector('button[title="Move to bottom"]').click();
        expect(ui._config.tabs[0].items).toEqual([SHIELD, '/items/cap', HAT]);

        ui._renderAssignedItems(list, 'gear');
        rowFor('cap').querySelector('button[title="Move to top"]').click();
        expect(ui._config.tabs[0].items).toEqual(['/items/cap', SHIELD, HAT]);
    });

    test('a stale move to top moves its own row', async () => {
        await start([`${SWORD}+5`, SHIELD, HAT, '/items/cap']);
        loadoutDropsSword();

        // Drawn at index 3; after the sync index 3 is past the end and index 2 is the cap itself
        rowFor('hat').querySelector('button[title="Move to top"]').click();
        expect(ui._config.tabs[0].items).toEqual([HAT, SHIELD, '/items/cap']);
    });

    test('a drag between rows moves the dragged entry onto the target entry', async () => {
        await start([`${SWORD}+5`, SHIELD, HAT, '/items/cap']);
        loadoutDropsSword();

        const drag = (type, row) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            event.dataTransfer = { effectAllowed: '', dropEffect: '' };
            row.dispatchEvent(event);
        };
        drag('dragstart', rowFor('cap'));
        drag('drop', rowFor('shield'));

        expect(ui._config.tabs[0].items).toEqual(['/items/cap', SHIELD, HAT]);
    });

    test('line breaks are told apart by which one they are', async () => {
        await start([`${SWORD}+5`, LB, SHIELD, LB, HAT]);
        loadoutDropsSword();
        expect(ui._config.tabs[0].items).toEqual([LB, SHIELD, LB, HAT]);

        // The second line break was drawn at index 3, where it still is only by chance; take the first instead
        const breaks = [...list.querySelectorAll('.toolasha-ct-assigned-item')].filter((row) =>
            row.textContent.includes('Line Break')
        );
        breaks[0].querySelector('button[title="Remove"]').click();

        expect(ui._config.tabs[0].items).toEqual([SHIELD, LB, HAT]);
    });
});

describe('the Fill with boxes of the editor', () => {
    const picks = () => document.querySelector('.toolasha-ct-editor-picks').style.display;
    const note = () => document.querySelector('.toolasha-ct-fill-note').textContent;
    const boxes = () => [...document.querySelectorAll('.toolasha-ct-fill input')];
    const words = () => boxes().map((box) => box.parentElement.textContent);
    const ticked = () => boxes().map((box) => box.checked);
    // The label, as a player presses it
    const press = (index) => boxes()[index].parentElement.querySelector('span').click();
    const tab = () => ui._config.tabs[0];
    const line = () => document.querySelector('.toolasha-ct-fill-line');
    const list = () => document.querySelector('.toolasha-ct-fill');
    const open = () => {
        ui._openEditor('gear');
        line().click();
    };

    afterEach(() => {
        setRules('char1', null);
        document.body.innerHTML = '';
    });

    test('ticks marks beside the picks and back, picks kept; a tab with loadouts is refused', async () => {
        setRules('char1', [
            { id: 'craft', label: '<b>Craft</b>', glyph: 'c', items: [] },
            { id: 'alchemy', label: 'Alchemy', glyph: '', items: [] },
        ]);
        await start();
        open();
        expect(words()).toEqual(['Items I pick', 'c <b>Craft</b>', 'Alchemy']);
        expect(boxes().map((box) => box.disabled)).toEqual([false, true, true]);
        document.querySelectorAll('.toolasha-ct-modal-overlay').forEach((el) => el.remove());

        ui._config = { ...ui._config, tabs: [{ ...tab(), loadoutBindings: {} }] };
        open();
        press(2);
        press(1);
        expect(ticked()).toEqual([true, true, true]);
        expect([tab().rule, tab().ruleMore.also, tab().ruleMore.picks]).toEqual(['craft', ['alchemy'], true]);
        expect(picks()).toBe('');

        press(0);
        expect([ticked(), picks(), tab().ruleMore.picks]).toEqual([[false, true, true], 'none', false]);

        press(1);
        press(2);
        // Nothing ticked is the picks
        expect([ticked(), picks(), note()]).toEqual([[true, false, false], '', '']);
        expect([tab().rule, tab().ruleMore]).toEqual([undefined, undefined]);
        press(0);
        expect(ticked()).toEqual([true, false, false]);
        expect(tab().items).toEqual([`${SWORD}+5`, SHIELD, HAT]);
    });

    test('a tab with loadouts can fill by In loadouts and by nothing else, its loadouts and picks kept', async () => {
        dm.settings = { loadoutSnapshot: true };
        loadoutSnapshotMock.getAllSnapshots = () => [];
        try {
            setRules('char1', [{ id: 'craft', label: 'Craft', glyph: '', items: [] }]);
            await start();
            const { loadoutBindings, items } = structuredClone(tab());
            open();
            expect(words()).toEqual(['Items I pick', 'Craft', '\u2694 In loadouts']);
            expect(boxes().map((box) => box.disabled)).toEqual([false, true, false]);

            press(2);
            press(0);
            expect([marksOf(tab()), picksShown(tab()), ticked()]).toEqual([['loadouts'], false, [false, false, true]]);
            expect([tab().loadoutBindings, tab().items]).toEqual([loadoutBindings, items]);

            press(2);
            expect([marksOf(tab()), ticked()]).toEqual([[], [true, false, false]]);
            expect([tab().loadoutBindings, tab().items]).toEqual([loadoutBindings, items]);
        } finally {
            dm.settings = {};
            delete loadoutSnapshotMock.getAllSnapshots;
        }
    });

    test('a press changes its own box only, on the fill a pull brought in since the boxes were drawn', async () => {
        setRules('char1', [
            { id: 'craft', label: 'Craft', glyph: '', items: [] },
            { id: 'alchemy', label: 'Alchemy', glyph: '', items: [] },
        ]);
        await start();
        ui._config = { ...ui._config, tabs: [{ ...tab(), loadoutBindings: {} }] };
        open();
        const at = Date.now() + 1000;
        const pulled = structuredClone(ui._config);
        const ruleMore = { at, also: ['from-elsewhere'], picks: true };
        Object.assign(pulled.tabs[0], { updatedAt: at, rule: 'craft', ruleAt: at, ruleMore });
        storageMock.storeFor('settings').set('char1_inventoryTabs_config', pulled);
        await ui._adoptPulledConfig({ settings: ['char1_inventoryTabs_config'] });
        expect(tab().rule).toBe('craft');

        press(2);

        expect(marksOf(tab())).toEqual(['craft', 'alchemy', 'from-elsewhere']);
        expect(picksShown(tab())).toBe(true);
        expect(ticked()).toEqual([true, true, true]);
    });

    test('keeps a mark that is not supplied now ticked', async () => {
        await start();
        ui._config = { ...ui._config, tabs: [{ ...tab(), loadoutBindings: {}, rule: 'craft-enhance' }] };
        open();
        expect(words()).toEqual(['Items I pick', 'Craft enhance (no marks yet)']);
        expect(ticked()).toEqual([false, true]);
        expect(picks()).toBe('none');
        expect(note()).not.toBe('');
    });

    test('opens from its line, names what is ticked, and Escape closes the list alone', async () => {
        setRules('char1', [{ id: 'alchemy', label: 'Alchemy', glyph: '', items: [] }]);
        await start();
        ui._config = { ...ui._config, tabs: [{ ...tab(), loadoutBindings: {} }] };
        ui._openEditor('gear');
        expect([list().hidden, line().textContent]).toEqual([true, 'Items I pick\u25be']);

        line().click();
        press(1);
        expect([list().hidden, line().title]).toEqual([false, 'Items I pick, Alchemy']);
        expect(line().getAttribute('aria-expanded')).toBe('true');

        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        boxes()[1].dispatchEvent(escape);
        expect([list().hidden, escape.defaultPrevented]).toEqual([true, true]);
        expect(document.querySelector('.toolasha-ct-modal-overlay')).not.toBeNull();

        line().click();
        document.querySelector('.toolasha-ct-editor-name').dispatchEvent(new Event('pointerdown', { bubbles: true }));
        expect([list().hidden, line().getAttribute('aria-expanded')]).toEqual([true, 'false']);
    });

    test('the editor keeps its height while the list is open, and until the press that closes it is done', async () => {
        setRules('char1', [{ id: 'alchemy', label: 'Alchemy', glyph: '', items: [] }]);
        await start();
        ui._openEditor('gear');
        const modal = document.querySelector('.toolasha-ct-modal');
        const real = window.getComputedStyle.bind(window);
        const style = vi
            .spyOn(window, 'getComputedStyle')
            .mockImplementation((el) => (el === modal ? { height: '500px' } : real(el)));
        line().click();
        press(1);
        expect(modal.style.height).toBe('500px');

        const name = document.querySelector('.toolasha-ct-editor-name');
        name.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        expect([list().hidden, modal.style.height]).toEqual([true, '500px']);
        name.dispatchEvent(new Event('pointerup', { bubbles: true }));
        await vi.waitFor(() => expect(modal.style.height).toBe(''));
        style.mockRestore();
    });
});
