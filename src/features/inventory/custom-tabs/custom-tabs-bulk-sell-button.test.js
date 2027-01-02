/**
 * @vitest-environment happy-dom
 *
 * The "Bulk sell" button on a custom tab's header, pressed for real: the real tabs panel, the real tab config
 * record and the real Bulk Sell Assistant, over a storage whose reads see only writes that have landed. A press
 * picks the tab in the assistant's panel and starts nothing.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    characterId: 'char1',
    settings: {},
    items: [],
    /** What is on disk, and what is still waiting out the write debounce */
    disk: new Map(),
    pending: [],
    /** Held open to park a read of the remembered tab */
    prefGate: null,
    navPresses: 0,
    navigations: [],
    /** The assistant's tab-strip watcher, to fire when the marketplace mounts late */
    onMutations: null,
}));

const flush = vi.hoisted(() => () => {
    for (const write of world.pending.splice(0)) {
        const value = write.fold ? write.fold(world.disk.get(write.key), write.value) : write.value;
        world.disk.set(write.key, structuredClone(value));
        write.resolve(true);
    }
});

vi.mock('../../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => {
            if (key.endsWith('_bulkSell_lastTab') && world.prefGate) await world.prefGate;
            return world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback;
        },
        tryGet: async (key) =>
            world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null },
        set: (key, value, _store, _immediate, options = {}) =>
            new Promise((resolve) => world.pending.push({ key, value, fold: options.fold, resolve })),
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        setSetting: () => {},
        getSettingValue: (_key, fallback = null) => fallback,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterName: () => 'Name',
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentActions: () => [],
        getActionDetails: () => null,
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese', isTradable: true },
                '/items/milk': { name: 'Milk', isTradable: true },
                '/items/bound': { name: 'Bound', isTradable: false },
            },
        }),
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop(), isTradable: true }),
        getInventory: () => world.items,
        get characterItems() {
            return world.items;
        },
        isItemLocked: () => false,
        isItemFavorite: () => false,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, register: () => () => {} },
}));
vi.mock('../inventory-sort.js', () => ({ default: { onModeChange: () => () => {}, currentMode: 'none' } }));
vi.mock('../inventory-badge-manager.js', () => ({ default: { onRepriced: () => () => {} } }));
vi.mock('../../combat/loadout-snapshot.js', () => ({
    default: {
        getAllSnapshots: () => [],
        snapshots: {},
        whenReady: async () => true,
        onUpdate: () => {},
        offUpdate: () => {},
    },
}));
vi.mock('../../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 100, bid: 90 }) } }));
vi.mock('../../market/marketplace-shortcuts.js', () => ({ default: {} }));
vi.mock('../../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (hrid) => world.navigations.push(hrid),
    insertTabInOrder: (container, tab) => container.appendChild(tab),
}));
vi.mock('../../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: (_root, onMutations) => {
        world.onMutations = onMutations;
        return () => {
            if (world.onMutations === onMutations) world.onMutations = null;
        };
    },
}));
vi.mock('../watchlist.js', () => ({ watchlistEntries: () => [] }));
vi.mock('../../../utils/inventory-reservations.js', () => ({
    ensureReservationsLoaded: async () => {},
    reservationsReadable: () => true,
    reservedElsewhere: () => 0,
    reservationDetail: () => ({ total: 0, byOwner: [] }),
}));
vi.mock('../../../utils/material-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateQueuedMaterialsForAction: () => new Map(),
}));

const { default: CustomTabsUI, PANEL_CSS } = await import('./custom-tabs-ui.js');
const { default: bulkSell } = await import('../../market/bulk-sell-assistant.js');
const data = await import('./custom-tabs-data.js');
const { setRules } = await import('./custom-tabs-rules.js');

const KEY = 'char1_inventoryTabs_config';
const INV = '/item_locations/inventory';
const stack = (name) => ({ itemHrid: `/items/${name}`, itemLocationHrid: INV, enhancementLevel: 0, count: 5 });
const tab = (id, name, items, extra = {}) => ({ id, name, color: null, open: true, items, children: [], ...extra });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let ui;

/** The marketplace's tab strip, as the game mounts it, visible */
function mountMarketplace() {
    const strip = document.createElement('div');
    strip.className = 'MuiTabs-flexContainer';
    strip.setAttribute('role', 'tablist');
    for (const label of ['Market Listings', 'My Listings']) {
        const button = document.createElement('button');
        button.textContent = label;
        strip.appendChild(button);
    }
    strip.getClientRects = () => [{}];
    document.body.appendChild(strip);
}

/** The strip mounts and the watcher hears of it */
function mountLate() {
    mountMarketplace();
    world.onMutations?.([
        { type: 'childList', target: document.body, addedNodes: [document.body.lastChild], removedNodes: [] },
    ]);
}

function addNav({ mounts = true } = {}) {
    const nav = document.createElement('div');
    nav.className = 'NavigationBar_nav__abc';
    const svg = document.createElement('svg');
    svg.setAttribute('aria-label', 'navigationBar.marketplace');
    nav.appendChild(svg);
    nav.addEventListener('click', () => {
        world.navPresses += 1;
        if (mounts) mountMarketplace();
    });
    document.body.appendChild(nav);
}

/** Draw a tab's header the way the layout does, and return it */
function header(tabId) {
    const holder = document.createElement('div');
    document.body.appendChild(holder);
    ui._injectSectionHeader(holder, data.findTab(ui._config, tabId).tab, 0, new Map(), 0);
    return holder.firstElementChild;
}
const sellButton = (el) => el.querySelector('.toolasha-ct-sell-btn');
const picker = () => document.querySelector('#mwi-bulk-sell-chip select');
const picked = () => picker()?.selectedOptions[0]?.textContent.trim();

async function start(tabs) {
    world.disk.set(KEY, { version: 1, tabs, selectedTabId: null });
    ui = new CustomTabsUI();
    await ui.initialize();
    await bulkSell.initialize();
}

beforeEach(() => {
    world.characterId = 'char1';
    world.settings = { inventoryTabs: true, market_bulkSellAssistant: true };
    world.items = [stack('cheese'), stack('milk'), stack('bound')];
    world.disk.clear();
    world.pending = [];
    world.prefGate = null;
    world.navPresses = 0;
    world.navigations = [];
    data._resetConfigRecords();
    window.Toolasha = { Market: { bulkSellAssistant: bulkSell } };
    addNav();
});

afterEach(async () => {
    // Land what is still waiting, so no write is left open for the next test's loads to wait on
    for (let i = 0; i < 3; i++) {
        flush();
        await tick();
    }
    ui?.cleanup();
    ui = null;
    bulkSell.disable();
    bulkSell.holdProviders = new Map();
    document.body.replaceChildren();
    document.head.replaceChildren();
    delete window.Toolasha;
});

describe('when the button is drawn', () => {
    test('only for a tab that turned it on and holds something Bulk Sell would look at', async () => {
        await start([
            tab('a', 'Keep', ['/items/milk']),
            tab('on', 'Sell', ['/items/cheese'], { sellButton: true }),
            tab('off', 'Off', ['/items/cheese']),
            tab('claimed', 'Claimed', ['/items/milk'], { sellButton: true }),
            tab('bound', 'Bound', ['/items/bound'], { sellButton: true }),
            tab('empty', 'Empty', [], { sellButton: true }),
            tab('parent', 'Parent', [], {
                sellButton: true,
                open: false,
                children: [tab('child', 'Child', ['/items/cheese+0', '/items/cheese'], { sellButton: true })],
            }),
        ]);
        expect(sellButton(header('a'))).toBeNull();
        expect(sellButton(header('off'))).toBeNull();
        expect(sellButton(header('bound'))).toBeNull();
        expect(sellButton(header('empty'))).toBeNull();
        // Milk is kept by the tab above, so a run would not offer it
        expect(sellButton(header('claimed'))).toBeNull();
        // Cheese is assigned to "Sell" above both, so neither the parent nor its child would offer it
        expect(sellButton(header('parent'))).toBeNull();
        expect(sellButton(header('child'))).toBeNull();
        expect(sellButton(header('on')).textContent).toBe('Bulk sell');
    });

    test('a parent is drawn one for what only its child tab holds', async () => {
        await start([
            tab('parent', 'Parent', [], { sellButton: true, children: [tab('child', 'Child', ['/items/cheese'])] }),
        ]);
        expect(sellButton(header('parent'))).not.toBeNull();
    });

    test('not with Bulk Sell off (as Iron Cow locks it), and it follows a live switch', async () => {
        await start([tab('t', 'Sell', ['/items/cheese'], { sellButton: true })]);
        const drawn = header('t');
        expect(sellButton(drawn)).not.toBeNull();

        world.settings.market_bulkSellAssistant = false;
        bulkSell.disable();
        expect(sellButton(drawn)).toBeNull();
        expect(drawn.classList.contains('toolasha-ct-section-header--sell')).toBe(false);
        expect(sellButton(header('t'))).toBeNull();

        const redraw = vi.spyOn(ui, '_applyLayout').mockImplementation(async () => {});
        ui._isActive = true;
        world.settings.market_bulkSellAssistant = true;
        await bulkSell.initialize();
        expect(redraw).toHaveBeenCalled();
    });

    test('both buttons sit left of the name, which takes the room that is left', async () => {
        window.Toolasha.Actions = { transmuteQueueWalk: {} };
        const long = 'A very long tab name that cannot fit a phone';
        await start([tab('t', long, ['/items/cheese'], { sellButton: true })]);
        ui._transmuteButton = () => Object.assign(document.createElement('button'), { className: 'alchemy' });
        const drawn = header('t');
        expect([...drawn.children].slice(1, 4).map((node) => node.className)).toEqual([
            'alchemy',
            'toolasha-ct-sell-btn',
            'toolasha-ct-section-name',
        ]);
        expect(drawn.classList.contains('toolasha-ct-section-header--sell')).toBe(true);
        expect(PANEL_CSS).toMatch(/--sell \.toolasha-ct-section-name \{[^}]*position: static;[^}]*min-width: 0;/);
    });

    test('the editor checkbox turns it on and off, stored as no field when off', async () => {
        await start([tab('t', 'Sell', ['/items/cheese'])]);
        vi.spyOn(ui, '_applyLayout').mockImplementation(async () => {});
        ui._openEditor('t');
        const box = document.querySelector('.toolasha-ct-sell-cb');
        expect(box.checked).toBe(false);
        box.click();
        expect(data.findTab(ui._config, 't').tab.sellButton).toBe(true);
        box.click();
        expect(Object.hasOwn(data.findTab(ui._config, 't').tab, 'sellButton')).toBe(false);
    });
});

describe('a press', () => {
    const tabs = () => [tab('a', 'Junk', ['/items/milk']), tab('b', 'Junk', ['/items/cheese'], { sellButton: true })];

    test('opens the marketplace and picks this tab of two with one name, and starts nothing', async () => {
        await start(tabs());
        const drawn = header('b');
        const toggled = vi.spyOn(ui, '_onToggleTabOpen').mockImplementation(() => {});
        const run = vi.spyOn(bulkSell, '_start');
        sellButton(drawn).click();
        await tick();
        expect(world.navPresses).toBe(1);
        expect(picker().value).toBe('b');
        expect(bulkSell.state).toBe('idle');
        expect(run).not.toHaveBeenCalled();
        expect(world.navigations).toEqual([]);
        expect(toggled).not.toHaveBeenCalled();
        expect(world.pending.map((write) => [write.key, write.value])).toContainEqual(['char1_bulkSell_lastTab', 'b']);
    });

    test('before the marketplace has mounted, the panel comes up with the tab picked once it does', async () => {
        await start(tabs());
        document.querySelector('[class*="NavigationBar_nav__"]').remove();
        addNav({ mounts: false });
        sellButton(header('b')).click();
        await tick();
        expect(picker()).toBeNull();
        mountLate();
        await tick();
        expect(picker().value).toBe('b');
    });

    test('a character switch before the marketplace mounts drops the press', async () => {
        await start(tabs());
        document.querySelector('[class*="NavigationBar_nav__"]').remove();
        addNav({ mounts: false });
        sellButton(header('b')).click();
        bulkSell.cleanup();
        world.characterId = 'char2';
        await bulkSell.initialize();
        mountLate();
        await tick();
        expect(picker()).toBeNull();
        expect(bulkSell.selectedTabId).toBe('all');
    });

    test('with the panel up on another tab only moves the pick', async () => {
        mountMarketplace();
        await start(tabs());
        bulkSell._togglePanel();
        await tick();
        picker().value = 'a';
        picker().dispatchEvent(new Event('change'));
        sellButton(header('b')).click();
        await tick();
        expect(world.navPresses).toBe(0);
        expect(bulkSell.panelVisible).toBe(true);
        expect(picker().value).toBe('b');
    });

    test('on a tab not written yet picks it, the run uses it, and the edit still lands', async () => {
        await start([tab('a', 'Other', ['/items/milk'])]);
        const added = data.addTab(ui._config, null, 'Fresh');
        ui._config = data.addItem(added.config, added.tabId, '/items/cheese');
        ui._config = data.setTabSellButton(ui._config, added.tabId, true);
        ui._save();
        await tick();
        expect(world.disk.get(KEY).tabs).toHaveLength(1);

        sellButton(header(added.tabId)).click();
        await tick();
        expect(picker().value).toBe(added.tabId);
        expect(picked()).toBe('Fresh');

        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await bulkSell._start();
        expect(bulkSell.queue.map((entry) => entry.itemHrid)).toEqual(['/items/cheese']);

        flush();
        await tick();
        flush();
        expect(world.disk.get(KEY).tabs.map((t) => t.name)).toEqual(['Other', 'Fresh']);
    });

    test('a run started just after an item left the tab does not sell that item', async () => {
        await start([tab('t', 'Sell', ['/items/cheese', '/items/milk'], { sellButton: true })]);
        const button = sellButton(header('t'));
        ui._config = data.removeItem(ui._config, 't', '/items/milk');
        ui._save();
        button.click();
        await tick();
        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await bulkSell._start();
        expect(bulkSell.queue.map((entry) => entry.itemHrid)).toEqual(['/items/cheese']);
    });

    test('on a renamed tab shows the new name', async () => {
        await start(tabs());
        const button = sellButton(header('b'));
        ui._config = data.renameTab(ui._config, 'b', 'Renamed');
        ui._save();
        button.click();
        await tick();
        expect(picker().value).toBe('b');
        expect(picked()).toBe('Renamed');
    });

    test('on a deleted tab says so and opens nothing', async () => {
        await start(tabs());
        const button = sellButton(header('b'));
        ui._config = data.removeTab(ui._config, 'b');
        button.click();
        await tick();
        expect(button.textContent).toBe('Tab not ready');
        expect(world.navPresses).toBe(0);
        expect(bulkSell.panelVisible).toBe(false);
    });

    test('a deleted tab under an open panel never becomes All items, however often Start is pressed', async () => {
        mountMarketplace();
        await start(tabs());
        bulkSell._togglePanel();
        await tick();
        const button = sellButton(header('b'));
        ui._config = data.removeTab(ui._config, 'b');
        button.click();
        await tick();
        expect(picker().value).toBe('b');
        expect(picked()).toBe('(tab not found)');
        const prepare = vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await bulkSell._start();
        await tick();
        await bulkSell._start();
        expect(prepare).not.toHaveBeenCalled();
        expect(bulkSell.queue).toEqual([]);
        expect(picker().value).toBe('b');
    });

    test('during a run shows the panel, says so and leaves the run its tab', async () => {
        await start(tabs());
        bulkSell.state = 'awaiting_confirm';
        bulkSell.queue = [{ itemHrid: '/items/milk', name: 'Milk', count: 5 }];
        bulkSell.current = bulkSell.queue[0];
        bulkSell.selectedTabId = 'a';
        const button = sellButton(header('b'));
        button.click();
        await tick();
        expect(button.textContent).toBe('Run in progress');
        expect(bulkSell.panelVisible).toBe(true);
        expect(bulkSell.selectedTabId).toBe('a');
        expect(bulkSell.state).toBe('awaiting_confirm');
    });

    test('while Start is still building the queue counts as a run', async () => {
        await start(tabs());
        bulkSell.selectedTabId = 'a';
        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        const starting = bulkSell._start();
        const button = sellButton(header('b'));
        button.click();
        expect(button.textContent).toBe('Run in progress');
        await starting;
        expect(bulkSell.queue.map((entry) => entry.itemHrid)).toEqual(['/items/milk']);
    });

    const main = () => document.querySelector('#mwi-bulk-sell-chip-main, #mwi-bulk-sell-chip .mwi-bulk-sell-chip-main');
    const queued = () => bulkSell.queue.map((entry) => `${entry.itemHrid}+${entry.enhancementLevel}`);

    test('the panel button sells one source: picker and button wait while the queue is built', async () => {
        world.items.push({ ...stack('cheese'), enhancementLevel: 3 });
        mountMarketplace();
        await start([
            tab('a', 'Up', ['/items/cheese+3'], { sellButton: true }),
            tab('b', 'Down', ['/items/cheese', '/items/cheese+3', '/items/milk'], { sellButton: true }),
        ]);
        const prepare = vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        sellButton(header('b')).click();
        await tick();
        main().click();
        expect(picker().disabled).toBe(true);
        expect(main().disabled).toBe(true);
        bulkSell._onMainClick();
        await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
        await tick();
        expect(prepare).toHaveBeenCalledTimes(1);
        // In the tab above too: kept
        expect(queued().sort()).toEqual(['/items/cheese+0', '/items/milk+0']);
        expect(picker().disabled).toBe(false);
    });

    test('Start pressed before the remembered tab is read runs that tab, not All items', async () => {
        mountMarketplace();
        await start(tabs());
        world.disk.set('char1_bulkSell_lastTab', 'a');
        let release;
        world.prefGate = new Promise((resolve) => {
            release = resolve;
        });
        const prepare = vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        bulkSell._togglePanel();
        main().click();
        await tick();
        expect(prepare).not.toHaveBeenCalled();
        release();
        await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
        expect(queued()).toEqual(['/items/milk+0']);
    });

    test.each([
        ['could not be read', () => (ui._configRead = false), 'reload the page'],
        ['are being synced', () => (ui._pullsPending = 1), 'still syncing'],
    ])('tabs that %s start nothing and say why', async (_name, make, says) => {
        mountMarketplace();
        await start(tabs());
        sellButton(header('b')).click();
        await tick();
        make();
        const prepare = vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        main().click();
        await tick();
        await tick();
        ui._pullsPending = 0;
        expect(prepare).not.toHaveBeenCalled();
        expect(bulkSell.queue).toEqual([]);
        expect(document.querySelector('#mwi-bulk-sell-chip').textContent).toContain(says);
        expect(picker().value).toBe('b');
    });

    test('a slow read of the remembered tab, already under way, does not overwrite the pick', async () => {
        mountMarketplace();
        await start(tabs());
        world.disk.set('char1_bulkSell_lastTab', 'a');
        let release;
        world.prefGate = new Promise((resolve) => {
            release = resolve;
        });
        bulkSell._togglePanel();
        sellButton(header('b')).click();
        await tick();
        expect(picker().value).toBe('b');
        release();
        await tick();
        expect(bulkSell.selectedTabId).toBe('b');
        expect(picker().value).toBe('b');
    });

    test('a button left from before a character switch picks nothing', async () => {
        await start(tabs());
        const button = sellButton(header('b'));
        world.characterId = 'char2';
        button.click();
        await tick();
        expect(button.textContent).toBe('Tab not ready');
        expect(world.navPresses).toBe(0);
        expect(bulkSell.selectedTabId).toBe('all');
        expect(world.pending.filter((write) => write.key.endsWith('_bulkSell_lastTab'))).toEqual([]);
    });

    test('with no way to the marketplace says to open it', async () => {
        await start(tabs());
        document.querySelector('[class*="NavigationBar_nav__"]').remove();
        const button = sellButton(header('b'));
        button.click();
        expect(button.textContent).toBe('Open the marketplace');
    });
});

test('a merge, an import and a normalize carry the field with the tab', async () => {
    const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');
    const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'Sell').config;
    const id = base.tabs[0].id;
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    await later();
    const on = data.setTabSellButton(base, id, true);
    // The item edit stamps the parent later: the button, an own field, still follows the copy that set it
    await later();
    const itemAdded = data.addItem(base, id, '/items/cheese');
    const fold = mergeForKey('settings', KEY).mergeForPull;
    for (const merged of [fold(on, itemAdded), fold(itemAdded, on)]) {
        expect(data.findTab(merged, id).tab.sellButton).toBe(true);
        expect(data.findTab(merged, id).tab.items).toEqual(['/items/cheese']);
    }
    expect(data.sanitizeImportedConfig(on).tabs[0].sellButton).toBe(true);
    world.disk.set(KEY, on);
    expect((await data.loadConfig('char1')).tabs[0].sellButton).toBe(true);
});

describe('a tab that fills by mark', () => {
    const [CHEESE, MILK] = ['/items/cheese', '/items/milk'];
    const marks = (...items) => setRules('char1', [{ id: 'craft', label: 'Craft', glyph: 'c', items }]);
    const marked = () => tab('r', 'Marked', [CHEESE, MILK], { rule: 'craft', sellButton: true });
    const main = () => document.querySelector('#mwi-bulk-sell-chip-main, #mwi-bulk-sell-chip .mwi-bulk-sell-chip-main');
    const queued = () => bulkSell.queue.map((entry) => entry.itemHrid);

    /** Open the panel on the tab and press Start */
    async function run() {
        bulkSell._togglePanel();
        await tick();
        picker().value = 'r';
        picker().dispatchEvent(new Event('change'));
        await tick();
        main().click();
        await tick();
        await tick();
    }

    beforeEach(() => {
        setRules('char1', null);
        mountMarketplace();
    });

    test('with no marks supplied it sells none of its stored items, its subtabs included', async () => {
        const sub = tab('s', 'Sub', [MILK]);
        await start([{ ...marked(), children: [sub] }]);
        const prepare = vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await run();
        expect(prepare).not.toHaveBeenCalled();
        expect(queued()).toEqual([]);
        expect(document.querySelector('#mwi-bulk-sell-chip').textContent).toContain('waiting for marks');
    });

    test.each([
        ['drawn but no longer marked', [CHEESE, MILK], [CHEESE]],
        ['marked but not drawn yet', [CHEESE], [CHEESE, MILK]],
    ])('an item %s is not sold', async (_name, drawn, live) => {
        await start([marked()]);
        marks(...drawn);
        // The tabs are showing with a finger on the bag: what is drawn holds while the marks move on
        ui._isActive = true;
        ui._touching = true;
        marks(...live);
        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await run();
        expect(queued()).toEqual([CHEESE]);
    });

    test('a hand tab beside a rule tab is not skipped at the press', async () => {
        world.items = [stack('cheese')];
        await start([tab('r', 'Hand', [CHEESE], { sellButton: true }), { ...marked(), id: 'm' }]);
        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await run();
        bulkSell.current = bulkSell.queue[0];
        expect(queued()).toEqual([CHEESE]);
        expect(bulkSell._hasLeftTab()).toBe(false);
    });

    test('an item whose mark goes mid-run is skipped at the press, not sold', async () => {
        await start([marked()]);
        marks(CHEESE, MILK);
        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        await run();
        expect(queued().sort()).toEqual([CHEESE, MILK]);
        bulkSell.current = bulkSell.queue[0];
        bulkSell.state = 'awaiting_confirm';
        bulkSell._render();
        bulkSell._mainHeldUntil = 0;
        bulkSell._render();
        const skip = vi.spyOn(bulkSell, '_skip').mockImplementation(() => {});
        const target = vi.spyOn(bulkSell, '_confirmTarget');
        marks(bulkSell.queue[1].itemHrid);
        main().click();
        expect(skip).toHaveBeenCalledWith('no longer in the tab');
        expect(target).not.toHaveBeenCalled();
    });
});

describe('the market confirm sent after the press', () => {
    test.each([
        ['with the mark still there is pressed', false],
        ['with the mark withdrawn is not pressed, and its post is taken back', true],
    ])('%s', async (_name, withdrawn) => {
        const marks = (...items) => setRules('char1', [{ id: 'craft', label: 'Craft', glyph: 'c', items }]);
        setRules('char1', null);
        mountMarketplace();
        await start([tab('r', 'Marked', [], { rule: 'craft', sellButton: true })]);
        marks('/items/cheese');
        vi.spyOn(bulkSell, '_prepareCurrent').mockImplementation(() => {});
        bulkSell.selectedTabId = 'r';
        await bulkSell._start();
        bulkSell.current = bulkSell.queue[0];
        bulkSell.state = 'awaiting_confirm';

        const confirm = document.createElement('button');
        const pressed = vi.fn();
        const root = document.createElement('div');
        root.id = 'root';
        root._reactRootContainer = { current: { child: { stateNode: confirm, memoizedProps: { onClick: pressed } } } };
        document.body.append(root, confirm);
        const retract = vi.fn();
        vi.spyOn(bulkSell, '_confirmTarget').mockReturnValue({ button: confirm });
        vi.spyOn(bulkSell, '_announcePost').mockImplementation(() => {
            bulkSell._retractPost = retract;
            return null;
        });
        vi.spyOn(bulkSell, '_syncLiveCountForConfirm').mockReturnValue(true);
        vi.spyOn(bulkSell, '_holdForMarket').mockReturnValue(false);
        vi.spyOn(bulkSell, '_awaitExactPrice').mockReturnValue(false);
        vi.spyOn(bulkSell, '_skip').mockImplementation(() => {});
        const main = () =>
            document.querySelector('#mwi-bulk-sell-chip-main, #mwi-bulk-sell-chip .mwi-bulk-sell-chip-main');
        bulkSell._togglePanel();
        bulkSell._render();
        bulkSell._mainHeldUntil = 0;
        bulkSell._render();
        main().click();
        if (withdrawn) setRules('char1', null);
        await tick();
        expect(pressed).toHaveBeenCalledTimes(withdrawn ? 0 : 1);
        expect(retract).toHaveBeenCalledTimes(withdrawn ? 1 : 0);
        setRules('char1', null);
    });
});
