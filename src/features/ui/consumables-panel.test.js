/** @vitest-environment happy-dom
 *
 * Whether the Consumables panel comes back.
 *
 * The target duration it measures against lives in `utils/consumable-target.js`
 * and is tested there, because the overlay tile reads the same setting.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { afterPatchData, beforePatchData, stampFor } from '../../__fixtures__/labyrinth-rules.js';

const store = vi.hoisted(() => ({ data: {} }));

/**
 * The game the panel is looking at, swapped between tests.
 *
 * Hoisted because `vi.mock` factories run before the module body — a plain
 * `let` would still be in its temporal dead zone when the mock is built.
 */
const game = vi.hoisted(() => ({
    items: {},
    actionDetail: null,
    inventory: [],
    latest: null,
    statsByName: {},
    characterData: null,
    currentActions: [],
    clientData: null,
    prices: {},
    equipment: new Map(),
    ownedEquipment: [],
    listings: [],
}));

const settings = vi.hoisted(() => ({ values: {}, listeners: {} }));

/** Who is logged in, and the data manager's event bus */
const bus = vi.hoisted(() => ({ characterId: 'char1', gameMode: 'standard', handlers: {} }));

// Background work waits on a gate the test holds, the stand-in for "feature startup has not finished"
const background = vi.hoisted(() => ({ gate: null }));
vi.mock('../../utils/background-work.js', () => ({
    runInBackground: async (_name, work) => {
        if (background.gate) await background.gate;
        return work();
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) => settings.values[key] ?? key !== 'ironCow_enabled',
        // Unknown keys keep answering 'compact' for the overlay's density
        getSettingValue: (key, fallback) =>
            settings.values[key] ?? (String(key).startsWith('market_') ? fallback : 'compact'),
        setSetting: (key, value) => {
            settings.values[key] = value;
            for (const callback of settings.listeners[key] || []) callback(value);
        },
        onSettingChange: (key, callback) => {
            (settings.listeners[key] ||= []).push(callback);
            return () => {
                settings.listeners[key] = (settings.listeners[key] || []).filter((cb) => cb !== callback);
            };
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, _name, fallback = null) => store.data[key] ?? fallback,
        tryGet: async (key) => ({ found: store.data[key] != null, value: store.data[key] ?? null }),
        set: async (key, value, _name, immediate = false) => {
            store.data[key] = value;
            store.immediate = { ...(store.immediate || {}), [key]: immediate };
            return true;
        },
        delete: async (key) => {
            delete store.data[key];
            return true;
        },
        getAllKeys: async () => Object.keys(store.data),
        getJSON: async (key, _name, fallback) => store.data[key] ?? fallback,
        setJSON: async (key, value) => {
            store.data[key] = value;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => game.items[hrid] || null,
        getActionDetails: () => game.actionDetail,
        getInventory: () => game.inventory,
        getMarketListings: () => game.listings,
        getEquipment: () => game.equipment,
        getInitClientData: () => game.clientData,
        getCommunityBuffLevel: () => game.communityLevel,
        getCurrentActions: () => game.currentActions,
        get characterData() {
            return game.characterData;
        },
        getSkills: () => [],
        // Per-character keys and the listeners that reload them: the panel's
        // open state is this character's, not the account's
        getCurrentCharacterId: () => bus.characterId,
        getCurrentCharacterGameMode: () => bus.gameMode,
        on: (event, handler) => {
            (bus.handlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            bus.handlers[event] = (bus.handlers[event] || []).filter((h) => h !== handler);
        },
        emit: (event, payload) => {
            for (const handler of bus.handlers[event] || []) handler(payload);
        },
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: (hrid) => game.prices[hrid] || {},
    // As the real one: `buy` is the player's Buy side where a test sets one, else the ask
    getItemPriceInfo: (hrid) => {
        const book = game.prices[hrid] || {};
        const price = ('buy' in book ? book.buy : book.ask) ?? null;
        return { price, estimated: price !== null && Boolean(book.askEstimated) };
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));
// What a Buy press parked for the next buy form, as the real manager holds it until a form takes it
const autofill = vi.hoisted(() => ({ parked: null }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({
        initialize: () => {},
        setQuantity: (quantity, { itemHrid = null } = {}) => {
            autofill.parked = { quantity, itemHrid };
        },
        clearQuantity: () => {
            autofill.parked = null;
        },
    }),
}));
vi.mock('../../utils/order-book.js', () => ({ estimateFillSeconds: () => null }));
const shopping = vi.hoisted(() => ({ calls: [] }));
vi.mock('./consumables-shopping-list.js', () => ({
    openShoppingList: (items, options) => shopping.calls.push({ items, options }),
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => game.latest },
}));
vi.mock('../combat-stats/combat-stats-calculator.js', () => ({
    valueOfLoot: () => ({ ask: 0, bid: 0, value: 0 }),
    calculatePlayerStats: (player) => game.statsByName[player.name] || {},
}));

const { consumablesPanel } = await import('./consumables-panel.js');
const { wasOpen, _resetCaches } = await import('../../utils/panel-geometry.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { highestOwnedEnhancements, resolveEnhancementLevel } = await import('../../utils/loadout-equipment.js');

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
    store.data = {};
    consumablesPanel._tab = null;
    settings.values = {};
    game.items = {};
    game.actionDetail = null;
    game.inventory = [];
    game.latest = null;
    game.statsByName = {};
    game.characterData = null;
    game.clientData = null;
    game.prices = {};
    game.equipment = new Map();
    game.ownedEquipment = [];
    shopping.calls.length = 0;
    game.currentActions = [];
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    consumablesPanel._readinessMemo = null;
    consumablesPanel._profiles = [];
    consumablesPanel._dungeonHistory = [];
    consumablesPanel.hide({ remember: false });
    bus.characterId = 'char1';
    _resetCaches();
});

const resolvedSnapshotEquipment = (snapshot) => {
    const owned = highestOwnedEnhancements(game.ownedEquipment);
    return (snapshot.equipment || []).map((equip) => ({
        ...equip,
        enhancementLevel: resolveEnhancementLevel(snapshot, equip, owned),
    }));
};

// `vi.spyOn` on a method that is already spied hands back the *existing* spy
// rather than wrapping it again, so an unrestored spy is a call history that
// carries into the next test that asks for one — "not called at all" then reads
// the calls the previous test made. `document.hidden` is the other half: a
// getter left stubbed answers for every test after it.
afterEach(() => {
    vi.restoreAllMocks();
});

describe('lab run target', () => {
    test('cycling the run target writes it immediately, so the supplies button reads the new one at once', async () => {
        const render = consumablesPanel._render;
        const runs = consumablesPanel._labRuns;
        consumablesPanel._render = () => {};
        try {
            consumablesPanel._labRuns = 5;
            consumablesPanel._cycleLabRuns();
            await Promise.resolve();
            expect(store.data.consumablesLabRuns).toBe(10);
            expect(store.immediate.consumablesLabRuns).toBe(true);
        } finally {
            consumablesPanel._render = render;
            consumablesPanel._labRuns = runs;
            delete store.data.consumablesLabRuns;
        }
    });
});

describe('the panel notices a move of the Buy side', () => {
    test('the pricing mode and both patient ticks are watched, so cost per day does not wait for the tick', () => {
        for (const key of ['profitCalc_pricingMode', 'profitCalc_patientTickBuy', 'profitCalc_patientTickSell']) {
            expect(settings.listeners[key]).toHaveLength(1);
        }
    });
});

describe('whether the panel was open', () => {
    test('a fresh panel opens centered in the available viewport', async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });

        consumablesPanel.show({ remember: false });
        await settled();

        expect(consumablesPanel.panel.style.left).toBe('139px');
        expect(consumablesPanel.panel.style.top).toBe('89px');
    });

    test('a fresh panel stays centered and reachable on a narrow viewport', async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 240 });

        consumablesPanel.show({ remember: false });
        await settled();

        expect(parseFloat(consumablesPanel.panel.style.left)).toBeGreaterThanOrEqual(8);
        expect(parseFloat(consumablesPanel.panel.style.left)).toBeLessThan(20);
        expect(parseFloat(consumablesPanel.panel.style.top)).toBeGreaterThanOrEqual(8);
        expect(parseFloat(consumablesPanel.panel.style.top)).toBeLessThan(30);
    });

    test('saved geometry still determines where the panel opens', async () => {
        store.data.panelGeometry = {
            consumablesPanel: { left: 24, top: 36, width: 500, height: 400 },
        };

        consumablesPanel.show({ remember: false });
        await settled();

        expect(consumablesPanel.panel.style.left).toBe('24px');
        expect(consumablesPanel.panel.style.top).toBe('36px');
    });

    test('opening it is remembered', async () => {
        consumablesPanel.show();
        await settled();

        await expect(wasOpen('consumablesPanel')).resolves.toBe(true);
    });

    test('and closing it is', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel.hide();
        await settled();

        await expect(wasOpen('consumablesPanel')).resolves.toBe(false);
    });

    test('Escape closes it', async () => {
        consumablesPanel.show();
        await settled();
        expect(consumablesPanel.panel).not.toBeNull();

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

        expect(consumablesPanel.panel).toBeNull();
    });

    test('Escape after it is already closed does nothing surprising', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel.hide();

        // The listener is torn down with the panel; a stray Escape afterwards
        // must not throw for want of a panel to close
        expect(() =>
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        ).not.toThrow();
    });

    test('going to the marketplace records the panel as closed', async () => {
        // It used to be filed as still open — "you went shopping, you did not
        // put the panel away" — but that memory never expired, so every later
        // page load reopened the panel, hours or days after the trip. Reported
        // from live use on 2026-09-18 as the panel opening itself at random.
        consumablesPanel.show();
        await settled();
        consumablesPanel._openShoppingList([]);
        await settled();

        await expect(wasOpen('consumablesPanel')).resolves.toBe(false);
    });

    test('buying a top-up records it as closed too', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._buy({ itemHrid: '/items/coffee' }, 10);
        await settled();

        await expect(wasOpen('consumablesPanel')).resolves.toBe(false);
    });
});

describe('opening the recommended buy form', () => {
    afterEach(() => {
        vi.useRealTimers();
        delete window.Toolasha;
        document.body.innerHTML = '';
    });

    const open = async (strategy, shortcuts) => {
        vi.useFakeTimers();
        window.Toolasha = { Market: { marketplaceShortcuts: shortcuts } };
        consumablesPanel._openRecommendedForm(strategy, '/items/swiftness_coffee');
        await vi.advanceTimersByTimeAsync(500);
    };

    test('a bid-only order opens New Buy Listing, not Buy Now', async () => {
        const shortcuts = {
            clickInstantActionButton: vi.fn(() => Promise.resolve()),
            clickListingButton: vi.fn(() => Promise.resolve()),
        };
        await open({ mode: 'order', noAsk: true }, shortcuts);
        expect(shortcuts.clickListingButton).toHaveBeenCalledWith('+ New Buy Listing', 'Button_buy', 3000, null);
        expect(shortcuts.clickInstantActionButton).not.toHaveBeenCalled();
    });

    test('a Buy Now that never appears says so instead of failing silently', async () => {
        const shortcuts = {
            clickInstantActionButton: vi.fn(() =>
                Promise.reject(new Error('Timeout waiting for instant action button: Buy'))
            ),
        };
        await open({ mode: 'instant' }, shortcuts);
        expect(document.body.textContent).toContain('Could not open Buy Now');
    });

    test('a cancelled search is not reported', async () => {
        const shortcuts = { clickInstantActionButton: vi.fn(() => Promise.reject(new Error('Cancelled'))) };
        await open({ mode: 'instant' }, shortcuts);
        expect(document.body.textContent).not.toContain('Could not open');
    });
});

describe('the dungeon entry-key row', () => {
    const DEN = '/actions/combat/chimerical_den';
    const KEY = '/items/chimerical_entry_key';

    /** A session in the Den: plenty of coffee, four clears in the hour */
    const denSession = () => {
        game.actionDetail = { combatZoneInfo: { isDungeon: true, dungeonInfo: { keyItemHrid: KEY } } };
        game.items[KEY] = { name: 'Chimerical Entry Key' };
        game.inventory = [
            { itemHrid: KEY, count: 4, itemLocationHrid: '/item_locations/inventory' },
            // The live inventory is what the panel now reads the coffee from
            { itemHrid: '/items/power_coffee', count: 1000, itemLocationHrid: '/item_locations/inventory' },
        ];
        game.latest = {
            durationSeconds: 3600,
            actionHrid: DEN,
            players: [{ name: 'Me', isCurrentPlayer: true }],
        };
        game.statsByName = {
            Me: {
                consumableBreakdown: [
                    // Lasts eleven and a half days, so the keys run out first
                    {
                        itemHrid: '/items/power_coffee',
                        itemName: 'Power Coffee',
                        inventoryAmount: 1000,
                        consumptionRate: 0.001,
                    },
                ],
                keyBreakdown: [{ itemHrid: KEY, itemName: 'Chimerical Entry Key', count: 4, pricePerItem: 90000 }],
            },
        };
    };

    const text = () => consumablesPanel.bodyEl.textContent;

    test('a dungeon run gets a key row at the measured clear rate', async () => {
        denSession();
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(text()).toContain('Chimerical Entry Key');
        // Four clears an hour is 96 keys a day
        expect(text()).toContain('96.0/day');
    });

    test('the key wins the limiting highlight when it runs out first', async () => {
        denSession();
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        // Four keys at four an hour is one hour, against days of coffee
        expect(text()).toContain('stops in 1h · Chimerical Entry Key');
    });

    test('a zone renders exactly as before: no key row', async () => {
        denSession();
        game.actionDetail = { combatZoneInfo: { isDungeon: false } };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(text()).toContain('Power Coffee');
        expect(text()).not.toContain('Entry Key');
    });

    test('no chests yet: the held count shows, the rates say so', async () => {
        denSession();
        game.statsByName.Me.keyBreakdown = [];
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(text()).toContain('Chimerical Entry Key');
        // No measured rate is not a zero rate — the row keeps the count and
        // labels the unknown rate instead of claiming it lasts forever.
        expect(text()).not.toContain('96.0/day');
        expect(text()).toContain('rate unknown');
        expect(text()).not.toContain('Stocked ✓');
        const keyRow = [...consumablesPanel.bodyEl.querySelectorAll('div[style*="grid-template-columns"]')].find(
            (row) => row.textContent.includes('Chimerical Entry Key')
        );
        expect(keyRow?.textContent).toContain('?');
    });

    test('unpriced key rows still use regular chests from the raw loot map', async () => {
        denSession();
        game.statsByName.Me.keyBreakdown = [];
        game.statsByName.Me.consumableBreakdown = [];
        game.inventory = game.inventory.filter((entry) => entry.itemHrid === KEY);
        game.latest.players[0].loot = {
            regular: { itemHrid: '/items/chimerical_chest', count: 4 },
            refinement: { itemHrid: '/items/chimerical_refinement_chest', count: 9 },
        };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(text()).toContain('96.0/day');
        expect(text()).not.toContain('rate unknown');
        expect(text()).toContain('unpriced');
    });
});

describe('the Buy-all widget', () => {
    /** A shortfall the walk can be pointed at */
    const shortfall = [
        { itemHrid: '/items/peach_gummy', count: 5 },
        { itemHrid: '/items/star_fruit_gummy', count: 3 },
    ];

    const widget = () => document.getElementById('toolasha-lab-buy-next');
    const mainLabel = () => document.querySelector('.toolasha-lab-buy-next-main')?.textContent || '';

    beforeEach(() => {
        game.items = {
            '/items/peach_gummy': { name: 'Peach Gummy' },
            '/items/star_fruit_gummy': { name: 'Star Fruit Gummy' },
        };
        consumablesPanel._buyQueue = [];
        consumablesPanel._buyWidgetHidden = false;
        consumablesPanel._buySettingsOpen = false;
    });

    test('an offered walk stays inline while the panel is expanded', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        consumablesPanel._syncBuyWidget();

        expect(widget()).toBe(null);
        expect(document.querySelectorAll('#toolasha-lab-buy-next')).toHaveLength(0);
        expect(document.querySelector('.toolasha-consumables-inline-next').textContent).toBe('▶ Walk buys');
    });

    test('long player labels wrap within a narrow panel without widening its controls', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel.panel.style.width = '294px';
        const longPlayerName = 'A very long current character name that should stay inside the picker';
        consumablesPanel._buyQueues = [
            { label: longPlayerName, queue: shortfall },
            { label: 'Labyrinth', queue: shortfall },
        ];
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());

        const row = document.querySelector('.toolasha-consumables-inline-walk');
        const picker = row.querySelector('select');

        expect(row.style.flexWrap).toBe('wrap');
        expect(row.style.maxWidth).toBe('100%');
        expect(row.querySelector('span').style.minWidth).toBe('0');
        expect(picker.style.minWidth).toBe('0');
        expect(picker.style.maxWidth).toBe('100%');
        expect(picker.options[0].textContent).toContain(longPlayerName);
        expect(row.querySelector('.toolasha-consumables-inline-next').style.whiteSpace).toBe('nowrap');
    });

    test('one row short is left to its own Buy link', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._registerBuyQueue('Combat', [shortfall[0]]);
        consumablesPanel._syncBuyWidget();

        expect(widget()).toBe(null);
    });

    test('offered controls stay with the panel when minimized and return on restore', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.minimizeCtl.button.click();
        consumablesPanel._syncBuyWidget();

        expect(widget()).toBe(null);
        expect(consumablesPanel.minimizeCtl.collapsed).toBe(true);

        document.querySelector('.toolasha-consumables-buy-settings').click();
        expect(consumablesPanel.minimizeCtl.collapsed).toBe(false);
        expect(document.querySelector('.toolasha-consumables-buy-settings-drawer')).not.toBe(null);
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        expect(document.querySelector('.toolasha-consumables-inline-next').textContent).toBe('▶ Walk buys');
        expect(widget()).toBe(null);
    });

    test('starting an inline walk opens one item and keeps the next step floating while shopping', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());

        document.querySelector('.toolasha-consumables-inline-next').click();

        expect(consumablesPanel.panel).toBe(null);
        expect(widget()).not.toBe(null);
        expect(document.querySelectorAll('#toolasha-lab-buy-next')).toHaveLength(1);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');

        document.querySelector('.toolasha-lab-buy-next-close').click();
        expect(widget()).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual([]);
    });

    test('a walking panel shows the next step inline and can cancel it', async () => {
        consumablesPanel._buyQueue = shortfall.slice();
        consumablesPanel.show();
        await settled();

        expect(widget()).toBe(null);
        expect(document.querySelector('.toolasha-consumables-inline-walk').textContent).toContain(
            'Next: Peach Gummy (2 left)'
        );
        document.querySelector('.toolasha-consumables-inline-cancel').click();
        expect(consumablesPanel._buyQueue).toEqual([]);
        expect(widget()).toBe(null);
    });

    test('starting a new walk after cancel keeps the remaining step available while shopping', async () => {
        consumablesPanel._buyQueue = shortfall.slice();
        consumablesPanel.show();
        await settled();

        document.querySelector('.toolasha-consumables-inline-cancel').click();
        expect(consumablesPanel._buyWidgetHidden).toBe(true);

        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        document.querySelector('.toolasha-consumables-inline-next').click();

        expect(consumablesPanel.panel).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual([shortfall[1]]);
        expect(widget()).not.toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('a dragged walk widget keeps its position when the panel is reopened and minimized', async () => {
        consumablesPanel._buyQueue = shortfall.slice();
        consumablesPanel.show();
        await settled();

        document.querySelector('.toolasha-consumables-inline-next').click();
        const floating = widget();
        vi.spyOn(floating, 'getBoundingClientRect').mockImplementation(() => {
            const left = Number.parseFloat(floating.style.left);
            const top = Number.parseFloat(floating.style.top);
            return {
                left: Number.isFinite(left) ? left : 500,
                top: Number.isFinite(top) ? top : 160,
                right: 600,
                bottom: 200,
                width: 100,
                height: 40,
                x: left || 500,
                y: top || 160,
                toJSON: () => {},
            };
        });
        const pointer = (type, target, x, y) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.assign(event, { button: 0, clientX: x, clientY: y });
            target.dispatchEvent(event);
        };

        pointer('pointerdown', floating, 510, 170);
        pointer('pointermove', document, 210, 110);
        pointer('pointerup', document, 210, 110);
        expect(floating.style.left).toBe('200px');
        expect(floating.style.top).toBe('100px');

        consumablesPanel.show();
        await settled();
        expect(widget()).toBe(null);

        consumablesPanel.minimizeCtl.button.click();
        await settled();

        expect(widget().style.left).toBe('200px');
        expect(widget().style.top).toBe('100px');
        expect(consumablesPanel._buyQueue).toEqual([shortfall[1]]);
    });

    test('a walk and its saved floating position survive minimizing and reopening the panel', async () => {
        consumablesPanel._buyWidgetPosition = { left: 120, top: 60 };
        consumablesPanel._buyQueue = shortfall.slice();
        consumablesPanel.show();
        await settled();

        consumablesPanel.minimizeCtl.button.click();
        await settled();
        expect(mainLabel()).toBe('▶ Next: Peach Gummy (2 left)');
        expect(widget().style.left).toBe('120px');
        expect(widget().style.top).toBe('60px');

        consumablesPanel.minimizeCtl.button.click();
        expect(widget()).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual(shortfall);
        expect(document.querySelector('.toolasha-consumables-inline-next').textContent).toBe('▶ Next');

        document.querySelector('.toolasha-consumables-inline-next').click();
        await settled();
        expect(widget()).not.toBe(null);
        expect(widget().style.left).toBe('120px');
        expect(widget().style.top).toBe('60px');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('the inline settings control keeps all buy rules editable', async () => {
        consumablesPanel.show();
        await settled();

        document.querySelector('.toolasha-consumables-buy-settings').click();
        const drawer = document.querySelector('.toolasha-consumables-buy-settings-drawer');

        const spread = drawer.querySelector('.mwi-widget-setting-market_consumableBuyMaxSpreadPct');
        const saving = drawer.querySelector('.mwi-widget-setting-market_consumableBuyMinSaving');
        const orderValue = drawer.querySelector('.mwi-widget-setting-market_consumableBuyMinOrderValue');
        spread.value = '7';
        spread.dispatchEvent(new Event('change'));
        saving.value = '25';
        saving.dispatchEvent(new Event('change'));
        orderValue.value = '1000';
        orderValue.dispatchEvent(new Event('change'));
        expect(settings.values.market_consumableBuyMaxSpreadPct).toBe(7);
        expect(settings.values.market_consumableBuyMinSaving).toBe(25);
        expect(settings.values.market_consumableBuyMinOrderValue).toBe(1000);

        const opens = drawer.querySelector('.mwi-widget-setting-market_consumableBuyOpenRecommended');
        opens.checked = false;
        opens.dispatchEvent(new Event('change'));
        expect(settings.values.market_consumableBuyOpenRecommended).toBe(false);
    });
});

describe('a restock shows at once', () => {
    test("the character's own held count reads the live inventory, party members keep the battle snapshot", () => {
        game.items['/items/coffee'] = { name: 'Coffee', consumableDetail: {} };
        game.inventory = [{ itemHrid: '/items/coffee', count: 25 }];
        game.latest = {
            durationSeconds: 600,
            players: [
                { name: 'Me', isCurrentPlayer: true },
                { name: 'Pal', isCurrentPlayer: false },
            ],
        };
        const entry = {
            itemHrid: '/items/coffee',
            itemName: 'Coffee',
            currentCount: 5,
            inventoryAmount: 5,
            consumptionRate: 0.001,
        };
        game.statsByName = {
            Me: { consumableBreakdown: [{ ...entry }] },
            Pal: { consumableBreakdown: [{ ...entry, currentCount: 7, inventoryAmount: 7 }] },
        };

        const players = consumablesPanel._players();
        const me = players.find((p) => p.isCurrent);
        const pal = players.find((p) => !p.isCurrent);

        // The battle snapshot said 5; the purchase already landed in the inventory
        expect(me.forecasts[0].held).toBe(25);
        // A party member's inventory is not visible, so the snapshot stands
        expect(pal.forecasts[0].held).toBe(7);
    });

    test('an empty inventory read leaves the snapshot counts alone', () => {
        game.inventory = [];
        game.latest = { durationSeconds: 600, players: [{ name: 'Me', isCurrentPlayer: true }] };
        game.statsByName = {
            Me: {
                consumableBreakdown: [
                    {
                        itemHrid: '/items/coffee',
                        itemName: 'Coffee',
                        currentCount: 5,
                        inventoryAmount: 5,
                        consumptionRate: 0.001,
                    },
                ],
            },
        };

        expect(consumablesPanel._players()[0].forecasts[0].held).toBe(5);
    });

    test('the daily total marks missing prices beside the known partial total', async () => {
        game.latest = { durationSeconds: 3600, players: [{ name: 'Me', isCurrentPlayer: true }] };
        game.prices['/items/spaceberry_cake'] = { ask: 100, bid: 90 };
        game.statsByName = {
            Me: {
                consumableBreakdown: [
                    {
                        itemHrid: '/items/spaceberry_cake',
                        itemName: 'Spaceberry Cake',
                        inventoryAmount: 100,
                        consumptionRate: 24 / 86400,
                        pricePerItem: 100,
                    },
                    {
                        itemHrid: '/items/blackberry_cake',
                        itemName: 'Blackberry Cake',
                        inventoryAmount: 100,
                        consumptionRate: 240 / 86400,
                        pricePerItem: null,
                    },
                ],
            },
        };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(consumablesPanel.bodyEl.textContent).toContain('Ask: 2K (1 unpriced) / Bid: 2K (1 unpriced)');

        delete game.prices['/items/spaceberry_cake'];
        game.statsByName.Me.consumableBreakdown = [game.statsByName.Me.consumableBreakdown[1]];
        consumablesPanel._render();

        expect(consumablesPanel.bodyEl.textContent).toContain('Ask: — (1 unpriced) / Bid: — (1 unpriced)');
    });

    test('the restock total marks what it could not price, for you and for a party member', async () => {
        game.latest = {
            durationSeconds: 3600,
            players: [
                { name: 'Me', isCurrentPlayer: true },
                { name: 'Ally', isCurrentPlayer: false },
            ],
        };
        game.prices['/items/spaceberry_cake'] = { ask: 100, bid: 90 };
        const breakdown = () => [
            {
                itemHrid: '/items/spaceberry_cake',
                itemName: 'Spaceberry Cake',
                inventoryAmount: 0,
                consumptionRate: 24 / 86400,
                pricePerItem: 100,
            },
            {
                itemHrid: '/items/blackberry_cake',
                itemName: 'Blackberry Cake',
                inventoryAmount: 3,
                consumptionRate: 240 / 86400,
                pricePerItem: null,
            },
            {
                itemHrid: '/items/mooberry_cake',
                itemName: 'Mooberry Cake',
                inventoryAmount: 0,
                consumptionRate: 12 / 86400,
                pricePerItem: null,
            },
        ];
        game.statsByName = { Me: { consumableBreakdown: breakdown() }, Ally: { consumableBreakdown: breakdown() } };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        // 24 priced at 100, plus 237 and 12 nobody prices: the 2K is not the whole bill
        expect(consumablesPanel.bodyEl.textContent).toContain('Buy all 273 · 2K (2 unpriced)');
        expect(consumablesPanel.bodyEl.textContent).toContain('Short 273 · 2K (2 unpriced)');

        // Nothing priced at all is a blank, never a bill of zero
        delete game.prices['/items/spaceberry_cake'];
        const unpriced = () => breakdown().map((entry) => ({ ...entry, pricePerItem: null }));
        game.statsByName = { Me: { consumableBreakdown: unpriced() }, Ally: { consumableBreakdown: unpriced() } };
        consumablesPanel._render();

        expect(consumablesPanel.bodyEl.textContent).toContain('Buy all 273 · — (3 unpriced)');
        expect(consumablesPanel.bodyEl.textContent).toContain('Short 273 · — (3 unpriced)');
        expect(consumablesPanel.bodyEl.textContent).not.toMatch(/(Buy all|Short) 273 · 0/);
    });

    test('an ask filled in from the market value with no sellers still buys by order at the bid', async () => {
        game.latest = { durationSeconds: 3600, players: [{ name: 'Me', isCurrentPlayer: true }] };
        // No sell listings: reconcileBook stands the market value in for the ask and flags it
        game.prices['/items/swiftness_coffee'] = { ask: 5080, bid: 5080, askEstimated: true, bidEstimated: false };
        game.statsByName = {
            Me: {
                consumableBreakdown: [
                    {
                        itemHrid: '/items/swiftness_coffee',
                        itemName: 'Swiftness Coffee',
                        inventoryAmount: 0,
                        consumptionRate: 320 / 86400,
                        // A per-item price from another source must not hide that nobody is selling
                        pricePerItem: 5080,
                    },
                ],
            },
        };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        const titles = [...consumablesPanel.bodyEl.querySelectorAll('[title]')].map((el) => el.title);
        expect(titles.some((t) => t.includes('\nPlace an order'))).toBe(true);
        expect(titles.some((t) => t.includes('\nBuy now'))).toBe(false);
    });

    test('known purchase totals identify slots whose consumption rates are unknown', async () => {
        game.items['/items/spaceberry_cake'] = { name: 'Spaceberry Cake', consumableDetail: {} };
        game.items['/items/blackberry_cake'] = { name: 'Blackberry Cake', consumableDetail: {} };
        game.prices['/items/spaceberry_cake'] = { ask: 100, bid: 90 };
        game.latest = { durationSeconds: 3600, players: [{ name: 'Me', isCurrentPlayer: true }] };
        game.statsByName = {
            Me: {
                consumableBreakdown: [
                    {
                        itemHrid: '/items/spaceberry_cake',
                        itemName: 'Spaceberry Cake',
                        inventoryAmount: 0,
                        consumptionRate: 24 / 86400,
                        pricePerItem: 100,
                    },
                    {
                        itemHrid: '/items/blackberry_cake',
                        itemName: 'Blackberry Cake',
                        inventoryAmount: 14,
                        consumptionRate: null,
                    },
                ],
            },
        };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(consumablesPanel.bodyEl.textContent).toContain('Buy all 24 known · 1 rate unknown');
        expect(consumablesPanel.bodyEl.textContent).toContain('Ask: 2K (1 rate unknown)');
    });

    const POUCH = '/items/guzzling_pouch';
    const TEA = '/items/wisdom_coffee';

    const setConcentrationFixture = () => {
        game.clientData = {
            itemDetailMap: {
                [POUCH]: {
                    equipmentDetail: {
                        type: '/equipment_types/pouch',
                        noncombatStats: { drinkConcentration: 0.1 },
                        noncombatEnhancementBonuses: { drinkConcentration: 0.002 },
                    },
                },
                [TEA]: {
                    consumableDetail: {
                        usableInActionTypeMap: { '/action_types/combat': true },
                        buffs: [
                            {
                                uniqueHrid: '/buff_uniques/wisdom_coffee',
                                typeHrid: '/buff_types/wisdom',
                                ratioBoost: 0,
                                ratioBoostLevelBonus: 0,
                                flatBoost: 0.12,
                                flatBoostLevelBonus: 0,
                                duration: 300000000000,
                            },
                        ],
                    },
                },
            },
        };
        game.items[TEA] = { name: 'Wisdom Coffee', consumableDetail: { buffs: [{ duration: 300000000000 }] } };
    };

    const idleCombatSnapshot = (overrides = {}) => ({
        name: 'Combat ★',
        isDefault: true,
        actionTypeHrid: '/action_types/combat',
        equipment: [{ itemLocationHrid: '/item_locations/pouch', itemHrid: POUCH, enhancementLevel: 0 }],
        food: [],
        drinks: [{ itemHrid: TEA }],
        ...overrides,
    });

    const useIdleSnapshotBridge = (snapshot) => {
        const previous = globalThis.window.Toolasha;
        globalThis.window.Toolasha = {
            Combat: {
                loadoutSnapshot: {
                    getAllSnapshots: () => [snapshot],
                    resolveEquipment: resolvedSnapshotEquipment,
                },
            },
        };
        return () => {
            if (previous === undefined) delete globalThis.window.Toolasha;
            else globalThis.window.Toolasha = previous;
        };
    };

    test('idle drink rate uses the selected snapshot and its resolved owned enhancement', () => {
        setConcentrationFixture();
        game.equipment = new Map([['/item_locations/pouch', { itemHrid: POUCH, enhancementLevel: 0 }]]);
        game.ownedEquipment = [{ itemHrid: POUCH, enhancementLevel: 10 }];
        const restoreBridge = useIdleSnapshotBridge(idleCombatSnapshot());

        try {
            const section = consumablesPanel._idleSection();

            // Guzzling Pouch's captured 10% concentration at the owned +10 level is
            // 12.9% for its 1x pouch slot: 86,400 / (300 / 1.129).
            expect(section.textContent).toContain('325.2/day');
        } finally {
            restoreBridge();
        }
    });

    test("the idle plan prices a refill on the player's Buy side, and says when that side has no price", () => {
        setConcentrationFixture();
        const COFFEES = ['patient', 'askless', 'unpriced', 'guessed'].map((name) => `/items/${name}_coffee`);
        const itemDetailMap = game.clientData.itemDetailMap;
        for (const hrid of COFFEES) itemDetailMap[hrid] = itemDetailMap[TEA];
        const previousPrices = game.prices;
        game.prices = {
            [COFFEES[0]]: { ask: 1000, bid: 100, buy: 100 },
            [COFFEES[1]]: { ask: null, bid: 100, buy: 100 },
            [COFFEES[2]]: { ask: 1000, bid: null, buy: null },
            [COFFEES[3]]: { ask: 1000, bid: 900, askEstimated: true },
        };
        const restoreBridge = useIdleSnapshotBridge(
            idleCombatSnapshot({ equipment: [], drinks: COFFEES.map((itemHrid) => ({ itemHrid })) })
        );
        try {
            const titles = [...consumablesPanel._idleSection().querySelectorAll('span')]
                .map((cell) => cell.title)
                .filter((title) => title.startsWith('Buy '));
            // 288 a day for the one day the panel plans by default
            expect(titles).toHaveLength(4);
            expect(titles[0]).toContain('Buy 288 for about 28,800 coins');
            expect(titles[1]).toContain('Buy 288 for about 28,800 coins');
            expect(titles[2]).not.toContain('for about');
            expect(titles[3]).toContain('Buy 288 for about 288,000 coins');
        } finally {
            game.prices = previousPrices;
            restoreBridge();
        }
    });

    test('an exact snapshot enhancement level overrides the higher owned copy', () => {
        setConcentrationFixture();
        game.equipment = new Map([['/item_locations/pouch', { itemHrid: POUCH, enhancementLevel: 10 }]]);
        game.ownedEquipment = [{ itemHrid: POUCH, enhancementLevel: 10 }];
        const restoreBridge = useIdleSnapshotBridge(idleCombatSnapshot({ useExactEnhancement: true }));

        try {
            const section = consumablesPanel._idleSection();

            // Exact +0 remains 10% concentration even though a +10 is owned/worn.
            expect(section.textContent).toContain('316.8/day');
        } finally {
            restoreBridge();
        }
    });

    test('an explicitly empty snapshot equipment set does not borrow live gear', () => {
        setConcentrationFixture();
        game.equipment = new Map([['/item_locations/pouch', { itemHrid: POUCH, enhancementLevel: 10 }]]);
        game.ownedEquipment = [{ itemHrid: POUCH, enhancementLevel: 10 }];
        const restoreBridge = useIdleSnapshotBridge(idleCombatSnapshot({ equipment: [] }));

        try {
            const section = consumablesPanel._idleSection();

            expect(section.textContent).toContain('288.0/day');
            expect(section.textContent).not.toContain('325.2/day');
        } finally {
            restoreBridge();
        }
    });

    test('an empty combat loadout keeps its selector and can switch back to food', async () => {
        const previousBridge = globalThis.window.Toolasha;
        const previousLoadoutPin = consumablesPanel._idleLoadoutName;
        const previousZonePin = consumablesPanel._idleZoneKey;
        const combatLoadout = {
            name: 'Combat Donut',
            isDefault: true,
            actionTypeHrid: '/action_types/combat',
            equipment: [],
            food: [{ itemHrid: '/items/blueberry_donut' }],
            drinks: [],
        };
        const allSkillsLoadout = {
            name: 'Empty Kit',
            isDefault: false,
            actionTypeHrid: '/action_types/combat',
            equipment: [],
            food: [],
            drinks: [],
        };
        globalThis.window.Toolasha = {
            Combat: {
                loadoutSnapshot: {
                    getAllSnapshots: () => [combatLoadout, allSkillsLoadout],
                    resolveEquipment: (snapshot) => snapshot.equipment || [],
                },
            },
        };
        game.clientData = {
            itemDetailMap: {
                '/items/blueberry_donut': {
                    categoryHrid: '/item_categories/food',
                    consumableDetail: {
                        cooldownDuration: 60000000000,
                        usableInActionTypeMap: { '/action_types/combat': true },
                        hitpointRestore: 80,
                        manapointRestore: 0,
                        recoveryDuration: 0,
                        buffs: null,
                    },
                },
            },
        };
        game.items['/items/blueberry_donut'] = {
            name: 'Blueberry Donut',
            consumableDetail: {
                cooldownDuration: 60000000000,
                usableInActionTypeMap: { '/action_types/combat': true },
                hitpointRestore: 80,
                manapointRestore: 0,
                recoveryDuration: 0,
                buffs: null,
            },
        };
        consumablesPanel._idleLoadoutName = null;
        consumablesPanel._idleZoneKey = 'last';

        try {
            consumablesPanel.show();
            await settled();

            expect(consumablesPanel.bodyEl.textContent).toContain('Blueberry Donut');
            expect(consumablesPanel.bodyEl.querySelector('select:not([data-skill-action-type])').value).toBe(
                'Combat Donut'
            );

            let loadoutSelect = consumablesPanel.bodyEl.querySelector('select:not([data-skill-action-type])');
            loadoutSelect.value = 'Empty Kit';
            loadoutSelect.dispatchEvent(new Event('change'));

            expect(consumablesPanel.bodyEl.textContent).toContain('No food or drinks in this loadout.');
            expect(consumablesPanel.bodyEl.textContent).not.toContain('Blueberry Donut');
            expect(consumablesPanel.bodyEl.textContent).not.toContain('HeldItemPer day');
            expect(consumablesPanel.bodyEl.querySelector('select:not([data-skill-action-type])')?.value).toBe(
                'Empty Kit'
            );
            expect(consumablesPanel._buyQueues.find((queue) => queue.label === 'Idle plan')).toBeUndefined();

            loadoutSelect = consumablesPanel.bodyEl.querySelector('select:not([data-skill-action-type])');
            loadoutSelect.value = 'Combat Donut';
            loadoutSelect.dispatchEvent(new Event('change'));

            expect(consumablesPanel.bodyEl.textContent).toContain('Blueberry Donut');
            expect(consumablesPanel.bodyEl.querySelector('select:not([data-skill-action-type])')?.value).toBe(
                'Combat Donut'
            );
        } finally {
            consumablesPanel.hide({ remember: false });
            consumablesPanel._idleLoadoutName = previousLoadoutPin;
            consumablesPanel._idleZoneKey = previousZonePin;
            if (previousBridge === undefined) delete globalThis.window.Toolasha;
            else globalThis.window.Toolasha = previousBridge;
        }
    });

    test('the idle plan stays absent when no eligible loadout exists', () => {
        const previousBridge = globalThis.window.Toolasha;
        globalThis.window.Toolasha = { Combat: { loadoutSnapshot: { getAllSnapshots: () => [] } } };
        try {
            expect(consumablesPanel._idleSection()).toBeNull();
        } finally {
            if (previousBridge === undefined) delete globalThis.window.Toolasha;
            else globalThis.window.Toolasha = previousBridge;
        }
    });

    test('an All Skills default is never the idle plan loadout: a combat default wins, none means no plan', () => {
        const previousBridge = globalThis.window.Toolasha;
        const previousPin = consumablesPanel._idleLoadoutName;
        const allSkills = { name: 'Everything', isDefault: true, ordinal: 0, actionTypeHrid: '', food: [], drinks: [] };
        const spare = { name: 'Spare', isDefault: false, ordinal: 1, actionTypeHrid: '/action_types/combat' };
        const fighting = { name: 'Fighting', isDefault: true, ordinal: 2, actionTypeHrid: '/action_types/combat' };
        const withSnapshots = (list) => {
            globalThis.window.Toolasha = {
                Combat: {
                    loadoutSnapshot: { getAllSnapshots: () => list, resolveEquipment: (snap) => snap.equipment || [] },
                },
            };
        };
        try {
            consumablesPanel._idleLoadoutName = null;
            withSnapshots([allSkills, spare, fighting]);
            const options = [...(consumablesPanel._idleSection()?.querySelectorAll('select option') || [])].map(
                (option) => option.value
            );
            expect(options).toEqual(expect.arrayContaining(['Fighting', 'Spare']));
            expect(options).not.toContain('Everything');
            withSnapshots([allSkills]);
            expect(consumablesPanel._idleSection()).toBeNull();
        } finally {
            consumablesPanel._idleLoadoutName = previousPin;
            if (previousBridge === undefined) delete globalThis.window.Toolasha;
            else globalThis.window.Toolasha = previousBridge;
        }
    });

    test('the selected idle food absent from the sim is unknown, not unused', () => {
        const previous = globalThis.window.Toolasha;
        try {
            globalThis.window.Toolasha = {
                Combat: {
                    loadoutSnapshot: {
                        getAllSnapshots: () => [
                            {
                                name: 'Combat ★',
                                isDefault: true,
                                actionTypeHrid: '/action_types/combat',
                                food: [{ itemHrid: '/items/blackberry_cake' }],
                                drinks: [],
                            },
                        ],
                    },
                },
            };
            game.items['/items/blackberry_cake'] = { name: 'Blackberry Cake', consumableDetail: {} };
            game.inventory = [
                {
                    itemHrid: '/items/blackberry_cake',
                    count: 14,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ];
            consumablesPanel._simRates = { perHour: { '/items/other_food': 5 } };
            consumablesPanel._simRatesByZone = {};

            const section = consumablesPanel._idleSection();
            expect(section.textContent).toContain('food rate unavailable for 1 item');
            expect(section.textContent).toContain('14');
            expect(section.textContent).toContain('?—??');
            expect(section.textContent).not.toContain('Stocked ✓');
        } finally {
            if (previous === undefined) delete globalThis.window.Toolasha;
            else globalThis.window.Toolasha = previous;
        }
    });

    test('idle food with no sim is not marked stocked', () => {
        const previous = globalThis.window.Toolasha;
        try {
            globalThis.window.Toolasha = {
                Combat: {
                    loadoutSnapshot: {
                        getAllSnapshots: () => [
                            {
                                name: 'Combat ★',
                                isDefault: true,
                                actionTypeHrid: '/action_types/combat',
                                food: [{ itemHrid: '/items/blackberry_cake' }],
                                drinks: [],
                            },
                        ],
                    },
                },
            };
            game.items['/items/blackberry_cake'] = { name: 'Blackberry Cake', consumableDetail: {} };
            game.inventory = [
                {
                    itemHrid: '/items/blackberry_cake',
                    count: 14,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ];
            consumablesPanel._simRates = null;
            consumablesPanel._simRatesByZone = {};

            const section = consumablesPanel._idleSection();
            expect(section.textContent).toContain('food unrated — run a sim to rate it');
            expect(section.textContent).toContain('?');
            expect(section.textContent).not.toContain('Stocked ✓');
        } finally {
            if (previous === undefined) delete globalThis.window.Toolasha;
            else globalThis.window.Toolasha = previous;
        }
    });

    test('an idle row that is out of stock with a book on both sides is bought now, at a stated cost', () => {
        setConcentrationFixture();
        game.prices[TEA] = { ask: 100, bid: 90 };
        // A second drink nobody sells: an order at the bid is still the only way to buy it
        const UNSOLD = '/items/lucky_coffee';
        game.clientData.itemDetailMap[UNSOLD] = game.clientData.itemDetailMap[TEA];
        game.items[UNSOLD] = { name: 'Lucky Coffee', consumableDetail: { buffs: [{ duration: 300000000000 }] } };
        game.prices[UNSOLD] = { ask: null, bid: 90 };
        // A third with no price at all
        const UNPRICED = '/items/swiftness_coffee';
        game.clientData.itemDetailMap[UNPRICED] = game.clientData.itemDetailMap[TEA];
        game.items[UNPRICED] = { name: 'Swiftness Coffee', consumableDetail: { buffs: [{ duration: 300000000000 }] } };
        game.inventory = [{ itemHrid: TEA, count: 3, itemLocationHrid: '/item_locations/inventory' }];
        const restoreBridge = useIdleSnapshotBridge(
            idleCombatSnapshot({ drinks: [{ itemHrid: TEA }, { itemHrid: UNSOLD }, { itemHrid: UNPRICED }] })
        );

        try {
            const section = consumablesPanel._idleSection();
            const titles = [...section.querySelectorAll('span')].map((el) => el.title).filter((t) => /^Buy \d/.test(t));
            expect(titles).toHaveLength(3);

            // 316.8 a day at 10% concentration, 3 held: 314 to buy at the ask of 100
            expect(titles[0]).toContain('Buy 314 for about 31,400 coins');
            expect(titles[0]).toContain('\nBuy now');
            expect(titles[0]).not.toContain('Nothing is for sale');

            expect(titles[1]).toContain('Buy 317.');
            expect(titles[1]).toContain('Nothing is for sale');

            // Unpriced stays unpriced: no cost is quoted
            expect(titles[2]).toContain('Buy 317.');
            expect(titles[2]).not.toContain('coins');
        } finally {
            restoreBridge();
        }
    });
});

describe('the readiness card is not stale', () => {
    const DEN = '/actions/combat/chimerical_den';
    const KEY = '/items/chimerical_entry_key';

    /** A party standing outside the Den, with keys in the bag */
    const partyAtTheDoor = (held = 4) => {
        game.actionDetail = {
            name: 'Chimerical Den',
            combatZoneInfo: { isDungeon: true, dungeonInfo: { keyItemHrid: KEY } },
        };
        game.items[KEY] = { name: 'Chimerical Entry Key' };
        game.inventory = [{ itemHrid: KEY, count: held, itemLocationHrid: '/item_locations/inventory' }];
        game.currentActions = [{ actionHrid: DEN, isDone: false, difficultyTier: 0 }];
        game.characterData = {
            character: { id: 'char1', name: 'Me' },
            partyInfo: {
                partySlotMap: {
                    1: { characterID: 'char1', characterName: 'Me' },
                    2: { characterID: 'ally-a', characterName: 'Ally A' },
                },
            },
        };
    };

    const players = (secondsLeft, includeUnknownRate = false) => [
        {
            name: 'Me',
            isCurrent: true,
            forecasts: [
                { itemHrid: '/items/power_coffee', name: 'Power Coffee', rateKnown: true, secondsLeft },
                ...(includeUnknownRate
                    ? [
                          {
                              itemHrid: '/items/blackberry_cake',
                              name: 'Blackberry Cake',
                              rateKnown: false,
                              secondsLeft: null,
                          },
                      ]
                    : []),
            ],
        },
    ];

    test('a party of two needs two and a half keys a clear, more with drop quantity', () => {
        partyAtTheDoor(100);
        const model = consumablesPanel._readinessModel(players(9000));
        expect(model.keys.runsCovered).toBe(40);

        game.latest = { players: [{ isCurrentPlayer: true, combatStats: { combatDropQuantity: 0.25 } }] };
        const boosted = consumablesPanel._readinessModel(players(9000));
        expect(boosted).not.toBe(model);
        expect(boosted.keys.runsCovered).toBe(32);
    });

    test('the card says when no drop quantity has been read', () => {
        partyAtTheDoor(100);
        const note = /only the community drop quantity buff is counted/;
        expect(consumablesPanel._readinessModel(players(9000)).footnotes.join(' ')).toMatch(note);

        // A bonus read as zero is the same key count, but no longer a guess
        game.latest = { players: [{ isCurrentPlayer: true, combatStats: { combatDropQuantity: 0 } }] };
        const read = consumablesPanel._readinessModel(players(9000));
        expect(read.footnotes.join(' ')).not.toMatch(note);
        expect(read.footnotes.join(' ')).toMatch(/your drop quantity bonus for everyone/);
    });

    test('a whole share is stated exactly and a fractional one as about, on every line', () => {
        const drawn = () => consumablesPanel._readinessSection(players(9000, true)).textContent;

        partyAtTheDoor(10);
        const half = drawn();
        expect(half).toContain('held · covers about 4');
        expect(half).toContain('about 4 runs');
        expect(half).toContain('Me in about 4 runs');

        partyAtTheDoor(100);
        game.characterData.partyInfo.partySlotMap = { 1: { characterID: 'char1', characterName: 'Me' } };
        expect(drawn()).not.toContain('about');
    });

    test('before any battle the community drop quantity buff is still counted', () => {
        partyAtTheDoor(100);
        game.communityLevel = 20;
        game.clientData = {
            ...game.clientData,
            communityBuffTypeDetailMap: {
                '/community_buff_types/combat_drop_quantity': {
                    buff: { flatBoost: 0.2, flatBoostLevelBonus: 0.005 },
                },
            },
        };

        const model = consumablesPanel._readinessModel(players(9000));

        // 2.5 chests each, 29.5% more: 3.2375 keys a clear
        expect(model.keysPerRun).toBeCloseTo(3.2375);
        expect(model.keys.runsCovered).toBe(30);
    });

    test('a solo run spends five keys a clear', () => {
        partyAtTheDoor(10);
        delete game.characterData.partyInfo.partySlotMap[2];
        const model = consumablesPanel._readinessModel(players(9000));
        expect(model.keys.runsCovered).toBe(2);
        expect(model.keys.shortfall).toBe(model.runsPlanned * 5 - 10);
    });

    test('buying keys invalidates the memo', () => {
        partyAtTheDoor(2);
        const before = consumablesPanel._readinessModel(players(9000));
        expect(before.keys.held).toBe(2);

        // Same party, same dungeon, same run target — only the bag changed
        game.inventory = [{ itemHrid: KEY, count: 20, itemLocationHrid: '/item_locations/inventory' }];
        const after = consumablesPanel._readinessModel(players(9000));

        expect(after).not.toBe(before);
        expect(after.keys.held).toBe(20);
    });

    test('a same-size member swap invalidates the memo', () => {
        partyAtTheDoor();
        const before = consumablesPanel._readinessModel(players(9000));
        expect(before.members.map((row) => row.name)).toContain('Ally A');

        game.characterData.partyInfo.partySlotMap[2] = { characterID: 'ally-b', characterName: 'Ally B' };
        const after = consumablesPanel._readinessModel(players(9000));

        expect(after.members.map((row) => row.name)).toContain('Ally B');
        expect(after.members.map((row) => row.name)).not.toContain('Ally A');
    });

    test('a fresh burn forecast invalidates the memo', () => {
        partyAtTheDoor();
        const before = consumablesPanel._readinessModel(players(9000));
        expect(before.members.find((row) => row.isSelf).secondsLeft).toBe(9000);

        // The collector rebuilds forecasts every refresh; drinking coffee moves
        // this one without changing any count in the old signature
        const after = consumablesPanel._readinessModel(players(600));

        expect(after.members.find((row) => row.isSelf).secondsLeft).toBe(600);
    });

    test('an unknown slot invalidates the memo and removes a complete-readiness claim', () => {
        partyAtTheDoor();
        const before = consumablesPanel._readinessModel(players(9000));
        expect(before.members.find((row) => row.isSelf).unknown).toBeNull();

        const after = consumablesPanel._readinessModel(players(9000, true));
        const me = after.members.find((row) => row.isSelf);
        expect(after).not.toBe(before);
        expect(me.unknown).toContain('rates are unknown');
        expect(after.stopsFirst).toMatchObject({ source: 'keys', known: 0, partial: 1 });
    });

    test('food changing behind a key that runs out first invalidates the memo', () => {
        partyAtTheDoor(2);
        const withKey = (foodSeconds) => {
            const [me] = players(foodSeconds);
            me.forecasts.push({
                itemHrid: KEY,
                name: 'Chimerical Entry Key',
                isKey: true,
                rateKnown: true,
                secondsLeft: 60,
            });
            return [me];
        };
        const before = consumablesPanel._readinessModel(withKey(600));
        expect(before.members.find((row) => row.isSelf).secondsLeft).toBe(600);

        const after = consumablesPanel._readinessModel(withKey(9000));

        expect(after.members.find((row) => row.isSelf).secondsLeft).toBe(9000);
    });

    test('changing your own gear invalidates the memo, so the lint is read again', () => {
        partyAtTheDoor();
        const before = consumablesPanel._readinessModel(players(9000));

        // Two pieces of the same base at different levels: the level is part of what changed
        game.equipment = new Map([
            ['/item_locations/main_hand', { itemHrid: '/items/sword', enhancementLevel: 3 }],
            ['/item_locations/off_hand', { itemHrid: '/items/shield', enhancementLevel: 0 }],
        ]);
        const equipped = consumablesPanel._readinessModel(players(9000));
        game.equipment.get('/item_locations/main_hand').enhancementLevel = 5;
        const enhanced = consumablesPanel._readinessModel(players(9000));

        expect(equipped).not.toBe(before);
        expect(enhanced).not.toBe(equipped);
        expect(consumablesPanel._readinessModel(players(9000))).toBe(enhanced);
    });

    test('nothing moving still reuses the model', () => {
        partyAtTheDoor();
        const first = consumablesPanel._readinessModel(players(9000));
        const second = consumablesPanel._readinessModel(players(9000));

        expect(second).toBe(first);
    });
});

describe('the five-second redraw', () => {
    const REFRESH_MS = 5000;

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        consumablesPanel.hide({ remember: false });
        vi.useRealTimers();
    });

    test('a folded panel is not rebuilt', () => {
        consumablesPanel.show({ remember: false });
        const render = vi.spyOn(consumablesPanel, '_render');

        consumablesPanel.minimizeCtl = { collapsed: true, destroy: () => {} };
        vi.advanceTimersByTime(REFRESH_MS * 3);

        expect(render).not.toHaveBeenCalled();
    });

    test('an open dropdown is not pulled out from under the pointer', async () => {
        consumablesPanel.show({ remember: false });
        const render = vi.spyOn(consumablesPanel, '_render');
        // The stored-readings re-read draws once on its own; let it
        await vi.advanceTimersByTimeAsync(0);
        render.mockClear();

        // A `<select>` inside the panel with the keyboard in it: the section
        // source pickers are exactly this, and rebuilding one shuts its list
        const picker = document.createElement('select');
        consumablesPanel.bodyEl.appendChild(picker);
        picker.focus();

        vi.advanceTimersByTime(REFRESH_MS * 2);
        expect(render).not.toHaveBeenCalled();

        picker.blur();
        vi.advanceTimersByTime(REFRESH_MS);
        expect(render).toHaveBeenCalled();
    });

    test('a hidden tab is not rebuilt', async () => {
        consumablesPanel.show({ remember: false });
        const render = vi.spyOn(consumablesPanel, '_render');
        await vi.advanceTimersByTimeAsync(0);
        render.mockClear();

        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        vi.advanceTimersByTime(REFRESH_MS * 3);
        expect(render).not.toHaveBeenCalled();

        hidden.mockReturnValue(false);
        vi.advanceTimersByTime(REFRESH_MS);
        expect(render).toHaveBeenCalled();
    });

    test('a setting flipped elsewhere repaints the panel now, not at the next tick', async () => {
        const { default: mockedConfig } = await import('../../core/config.js');
        consumablesPanel.show({ remember: false });
        const render = vi.spyOn(consumablesPanel, '_render');
        await vi.advanceTimersByTimeAsync(0);
        render.mockClear();

        // The body reads this while it draws, and the redraw used to be the
        // five-second tick and nothing else — so the settings page and the open
        // panel disagreed until it came round
        mockedConfig.setSetting('consumables_idleLoadoutPlan', false);

        expect(render).toHaveBeenCalled();
    });

    test('unchanged inputs leave the DOM nodes alone', async () => {
        consumablesPanel.show({ remember: false });
        await vi.advanceTimersByTimeAsync(0);

        consumablesPanel._render();
        const before = consumablesPanel.bodyEl.firstElementChild;
        expect(before).not.toBeNull();

        // Same game state, so the scratch build serialises identically and the
        // live body is kept rather than swapped — node identity is the proof
        consumablesPanel._render();
        expect(consumablesPanel.bodyEl.firstElementChild).toBe(before);
    });
});

describe('switching character', () => {
    test('the departing character’s panel is torn down without recording a close', async () => {
        consumablesPanel.show();
        await settled();
        const departing = consumablesPanel.panel;
        expect(departing).not.toBe(null);

        // char2 has nothing flagged open, so the pass finds nothing to reopen
        bus.characterId = 'char2';
        _resetCaches();
        dataManager.emit('character_switched', {});
        await settled();

        expect(consumablesPanel.panel).toBe(null);
        expect(departing.isConnected).toBe(false);

        // char1's flag is untouched: a switch is not the user putting the panel
        // away, and recording it as one would write into char2's flags instead
        bus.characterId = 'char1';
        _resetCaches();
        await expect(wasOpen('consumablesPanel')).resolves.toBe(true);
    });

    test('the arriving character’s panel reopens', async () => {
        // char2 left it open last time
        bus.characterId = 'char2';
        consumablesPanel.show();
        await settled();
        consumablesPanel.hide({ remember: false });

        // char1 is the one logged in, and did not leave it open
        bus.characterId = 'char1';
        _resetCaches();
        dataManager.emit('character_switched', {});
        await settled();
        expect(consumablesPanel.panel).toBe(null);

        // now back to char2
        bus.characterId = 'char2';
        _resetCaches();
        dataManager.emit('character_switched', {});
        await settled();

        expect(consumablesPanel.panel).not.toBe(null);
    });

    test('a quantity parked by a Buy press does not wait for the arriving character’s buy form', async () => {
        settings.values.market_consumableBuyOpenRecommended = false;
        game.items['/items/spaceberry_cake'] = { name: 'Spaceberry Cake', consumableDetail: {} };
        game.prices['/items/spaceberry_cake'] = { ask: 100, bid: 90 };
        game.latest = { durationSeconds: 3600, players: [{ name: 'Me', isCurrentPlayer: true }] };
        game.statsByName = {
            Me: {
                consumableBreakdown: [
                    {
                        itemHrid: '/items/spaceberry_cake',
                        itemName: 'Spaceberry Cake',
                        inventoryAmount: 3,
                        consumptionRate: 24 / 86400,
                        pricePerItem: 100,
                    },
                ],
            },
        };
        autofill.parked = null;
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        // The row's own Buy cell: 24 a day, 3 held
        const cell = [...consumablesPanel.bodyEl.querySelectorAll('span')].find((el) => /^Buy 21\b/.test(el.title));
        cell.click();
        expect(autofill.parked).toEqual({ quantity: 21, itemHrid: '/items/spaceberry_cake' });

        // No buy form was opened for it; the player logs into another character instead
        bus.characterId = 'char2';
        _resetCaches();
        dataManager.emit('character_switched', {});
        await settled();

        expect(autofill.parked).toBe(null);
    });
});

describe('the Buy all craft bill', () => {
    test('asks for the bag plus the uncollected units plus the count, since the bill nets both itself', async () => {
        const openCraftBill = vi.fn();
        window.Toolasha = { Actions: { missingMaterialsButton: { openCraftBill } } };
        game.actionDetail = { outputItems: [{ itemHrid: '/items/key', count: 1 }] };
        game.listings = [
            {
                id: 1,
                isSell: false,
                itemHrid: '/items/cheese',
                enhancementLevel: 0,
                status: '/market_listing_status/filled',
                orderQuantity: 400,
                filledQuantity: 400,
                unclaimedItemCount: 400,
            },
        ];
        const row = {
            itemHrid: '/items/key',
            name: 'Key',
            craftActionHrid: '/actions/x',
            rateKnown: true,
            perDay: 1e9,
            held: 0,
            price: 1,
        };
        await consumablesPanel._openKeyMaterials([row], [{ itemHrid: '/items/cheese', count: 600, held: 0 }]);
        game.listings = [];
        expect(openCraftBill).toHaveBeenCalledTimes(1);
        // The bill's own deduction (bag 0 + unclaimed 400) then lands on the 600 the row shows
        expect(openCraftBill.mock.calls[0][1]).toEqual([{ itemHrid: '/items/cheese', count: 1000 }]);
    });
});

describe('the Buy all craft bill with buy orders resting', () => {
    test('hands the bill the orders its total was netted by, so their fills are credited per order', async () => {
        const openCraftBill = vi.fn();
        window.Toolasha = { Actions: { missingMaterialsButton: { openCraftBill } } };
        game.actionDetail = { outputItems: [{ itemHrid: '/items/key', count: 1 }] };
        const row = {
            itemHrid: '/items/key',
            name: 'Key',
            craftActionHrid: '/actions/x',
            rateKnown: true,
            perDay: 1e9,
            held: 0,
            price: 1,
        };
        // 1,000 wanted, 400 on order: the panel's count is 600
        await consumablesPanel._openKeyMaterials(
            [row],
            [{ itemHrid: '/items/cheese', count: 600, held: 0, onOrder: 400 }]
        );
        expect(openCraftBill.mock.calls[0][1]).toEqual([{ itemHrid: '/items/cheese', count: 600, onOrder: 400 }]);
    });

    test('a key on the craft route is handed over as a description, with the orders its count was netted by (#1135)', async () => {
        const openCraftBill = vi.fn();
        window.Toolasha = { Actions: { missingMaterialsButton: { openCraftBill } } };
        game.actionDetail = { outputItems: [{ itemHrid: '/items/key', count: 3 }] };
        const row = {
            itemHrid: '/items/key',
            name: 'Key',
            craftActionHrid: '/actions/x',
            rateKnown: true,
            perDay: 1e9,
            held: 0,
            onOrder: 40,
            price: 1,
        };
        await consumablesPanel._openKeyMaterials([row]);
        const [craft] = openCraftBill.mock.calls[0][0];
        // The bill re-derives the crafts from the key's stock, so it needs the key, its output and what is short
        expect(craft).toMatchObject({ actionHrid: '/actions/x', keyHrid: '/items/key', perCraft: 3, onOrder: 40 });
        expect(craft.numActions).toBe(Math.ceil(craft.count / 3));
        expect(craft.count).toBeGreaterThan(0);
    });

    describe('a key its open order covers (#1139)', () => {
        const short = {
            itemHrid: '/items/key',
            name: 'Key',
            craftActionHrid: '/actions/x',
            rateKnown: true,
            perDay: 1e9,
            held: 0,
            price: 1,
        };
        const coveredRow = {
            itemHrid: '/items/chest_key',
            name: 'Chest key',
            craftActionHrid: '/actions/y',
            rateKnown: true,
            perDay: 1e9,
            held: 0,
            onOrder: 1e12,
            price: 1,
        };
        const setup = () => {
            const openCraftBill = vi.fn();
            window.Toolasha = { Actions: { missingMaterialsButton: { openCraftBill } } };
            game.actionDetail = { outputItems: [{ itemHrid: '/items/key', count: 1 }] };
            return openCraftBill;
        };

        test('rides along with a craft that opens the bill, as a zero count, after the short crafts', async () => {
            const openCraftBill = setup();
            await consumablesPanel._openKeyMaterials([coveredRow, short]);
            const crafts = openCraftBill.mock.calls[0][0];
            expect(crafts).toHaveLength(2);
            expect(crafts[0]).toMatchObject({ keyHrid: '/items/key' });
            expect(crafts[0].count).toBeGreaterThan(0);
            expect(crafts[1]).toMatchObject({ keyHrid: '/items/chest_key', count: 0 });
            // Credited only up to what the target needs (the same as the identical short row's count), never the
            // whole 1e12 on order: cancelling it must not bring back more keys than the target asks for
            expect(crafts[1].onOrder).toBe(crafts[0].count);
            expect(crafts[1].onOrder).toBeLessThan(1e12);
        });

        test('never opens a bill by itself', async () => {
            const openCraftBill = setup();
            await consumablesPanel._openKeyMaterials([coveredRow]);
            expect(openCraftBill).not.toHaveBeenCalled();
        });

        test('a row with nothing on order and nothing short is not carried', async () => {
            const openCraftBill = setup();
            await consumablesPanel._openKeyMaterials([{ ...coveredRow, onOrder: 0, held: 1e12 }, short]);
            expect(openCraftBill.mock.calls[0][0]).toHaveLength(1);
        });
    });
});

describe('the labyrinth buy all', () => {
    beforeEach(() => {
        consumablesPanel._tab = 'labyrinth';
    });

    const SUPPLIES = ['/items/basic_torch', '/items/basic_shroud', '/items/basic_beacon'];

    beforeEach(() => {
        game.clientData = { itemDetailMap: Object.fromEntries(SUPPLIES.map((h) => [h, {}])) };
        for (const hrid of SUPPLIES) game.items[hrid] = { name: hrid.split('/').pop() };
        game.characterData = {
            characterInfo: { labyrinthTorchCap: 100, labyrinthShroudCap: 4, labyrinthBeaconCap: 5 },
        };
        game.inventory = [];
    });

    test('the whole lab shortfall goes to the marketplace in one gesture', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        // Five runs is the default target: 5x(100 torches + 4 shrouds + 5 beacons)
        const buyAll = [...consumablesPanel.bodyEl.querySelectorAll('span')].find((el) =>
            el.textContent.startsWith('Buy all 545')
        );
        expect(buyAll).toBeTruthy();

        buyAll.click();
        expect(shopping.calls).toHaveLength(1);
        expect(shopping.calls[0].items.map((i) => [i.itemHrid, i.count])).toEqual([
            ['/items/basic_torch', 500],
            ['/items/basic_shroud', 20],
            ['/items/basic_beacon', 25],
        ]);
        // Names ride along so the marketplace tabs can label themselves
        expect(shopping.calls[0].items.every((i) => typeof i.name === 'string' && i.name)).toBe(true);
    });

    test('a supply recent runs never spent does not read as lasting 0 runs', async () => {
        consumablesPanel.show();
        await settled();
        settings.values.consumables_labPerRunBasis = 'measured';
        consumablesPanel._ledgerRuns = [{ id: 1, startTrusted: true, spent: { torch: 40, shroud: 0, beacon: 1 } }];
        const need = consumablesPanel._labNeedsPerRun().find((n) => n.kind === 'shroud');
        expect(need.perRun).toBe(0);

        const row = consumablesPanel._labRow(need.itemHrid, need.perRun, consumablesPanel.labRuns, [], need);

        expect(row.children[5].textContent).toBe('✓');
        expect(row.children[6].textContent).toBe('—');
    });

    test('the lab total marks supplies it could not price instead of reading as free', async () => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();
        // Nothing has a price
        expect(consumablesPanel.bodyEl.textContent).toContain('Buy all 545 · — (3 unpriced)');

        // 500 torches at 10; shrouds and beacons still unpriced
        game.prices['/items/basic_torch'] = { ask: 10, bid: 9 };
        consumablesPanel._render();
        expect(consumablesPanel.bodyEl.textContent).toContain('Buy all 545 · 5K (2 unpriced)');

        game.prices['/items/basic_shroud'] = { ask: 100, bid: 90 };
        game.prices['/items/basic_beacon'] = { ask: 40, bid: 30 };
        consumablesPanel._render();
        expect(consumablesPanel.bodyEl.textContent).toContain('Buy all 545 · 8K');
        expect(consumablesPanel.bodyEl.textContent).not.toContain('unpriced');
    });

    test('a supply is named by the tier picked for the next run, not the last run’s', () => {
        game.clientData.itemDetailMap['/items/expert_torch'] = {};
        game.characterData.labyrinth = { isActive: false, torchItemHrid: '/items/basic_torch' };
        game.characterData.characterSetting = { labyrinthTorchHrid: '/items/expert_torch' };
        game.inventory = [
            { itemHrid: '/items/basic_torch', itemLocationHrid: '/item_locations/inventory', count: 5000 },
        ];

        const names = consumablesPanel._labNeedsPerRun().map((need) => need.itemHrid);

        expect(names).toContain('/items/expert_torch');
        expect(names).not.toContain('/items/basic_torch');
    });

    test('a supply with an empty pick is said not to go into the next run', async () => {
        game.characterData.characterSetting = {
            labyrinthTorchHrid: '/items/basic_torch',
            labyrinthShroudHrid: '',
            labyrinthBeaconHrid: '/items/basic_beacon',
        };
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        expect(consumablesPanel.bodyEl.textContent).toContain('shroud: none picked for the next run');
        expect(consumablesPanel.bodyEl.textContent).not.toContain('torch: none picked');
    });

    describe('the crates a restock is sized for', () => {
        const crates = () =>
            consumablesPanel
                ._labNeedsPerRun()
                .filter((need) => need.itemHrid.endsWith('_crate'))
                .map((need) => [need.itemHrid, need.perRun]);

        test("are the ones picked now, not the last run's", () => {
            game.characterData.labyrinth = {
                isActive: false,
                teaCrateItemHrid: '/items/basic_tea_crate',
                foodCrateItemHrid: '/items/basic_food_crate',
            };
            game.characterData.characterSetting = {
                labyrinthTeaCrateHrid: '/items/expert_tea_crate',
                labyrinthCoffeeCrateHrid: '/items/expert_coffee_crate',
            };
            expect(crates()).toEqual([
                ['/items/expert_tea_crate', 1],
                ['/items/expert_coffee_crate', 1],
            ]);
        });

        test('are none when nothing is picked, whatever the last run carried', () => {
            game.characterData.labyrinth = { isActive: false, teaCrateItemHrid: '/items/basic_tea_crate' };
            game.characterData.characterSetting = { labyrinthTeaCrateHrid: '', labyrinthCoffeeCrateHrid: '' };
            expect(crates()).toEqual([]);
            game.characterData.characterSetting = undefined;
            expect(crates()).toEqual([]);
        });

        test("ignore the crates of a run that is still open: they are not the next run's", () => {
            game.characterData.labyrinth = { isActive: true, teaCrateItemHrid: '/items/basic_tea_crate' };
            game.characterData.characterSetting = { labyrinthTeaCrateHrid: '/items/expert_tea_crate' };
            expect(crates()).toEqual([['/items/expert_tea_crate', 1]]);
        });
    });

    test('a narrow panel stacks the lab rows in two lines with the name and Lasts, not a seven-column grid', async () => {
        consumablesPanel.show();
        await settled();
        Object.defineProperty(consumablesPanel.bodyEl, 'clientWidth', { configurable: true, get: () => 358 });
        consumablesPanel._render();
        try {
            const rows = [...consumablesPanel.bodyEl.querySelectorAll('div')].filter(
                (el) => el.children.length === 2 && el.textContent.includes('basic_torch')
            );
            expect(rows.length).toBeGreaterThan(0);
            const [top, bottom] = rows[rows.length - 1].children;
            expect(top.textContent).toContain('basic_torch');
            expect(top.textContent).toMatch(/runs?/);
            expect(bottom.textContent).toContain('/run');
            expect(
                [...consumablesPanel.bodyEl.querySelectorAll('div')].some((el) =>
                    el.style.gridTemplateColumns.includes('76px')
                )
            ).toBe(false);
        } finally {
            consumablesPanel._narrow = false;
        }
    });

    test('own buy orders come off both the rows and the Buy all queue', async () => {
        game.listings = [
            // 300 torches still to fill and 200 bought but uncollected cover the 500 torches
            {
                id: 1,
                isSell: false,
                itemHrid: '/items/basic_torch',
                enhancementLevel: 0,
                status: '/market_listing_status/active',
                orderQuantity: 500,
                filledQuantity: 200,
                unclaimedItemCount: 200,
            },
        ];
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        const queue = consumablesPanel._buyQueues.find((q) => q.label === 'Labyrinth').queue;
        expect(queue.map((q) => q.itemHrid)).not.toContain('/items/basic_torch');
        expect(consumablesPanel.bodyEl.textContent).toContain('✓ (200 to collect)');
        game.listings = [];
    });

    test('a fully stocked lab shows no buy-all line', async () => {
        game.inventory = [
            { itemHrid: '/items/basic_torch', count: 500, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/basic_shroud', count: 50, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/basic_beacon', count: 50, itemLocationHrid: '/item_locations/inventory' },
        ];
        consumablesPanel.show();
        await settled();
        consumablesPanel._render();

        const buyAll = [...consumablesPanel.bodyEl.querySelectorAll('span')].find((el) =>
            el.textContent.startsWith('Buy all')
        );
        expect(buyAll).toBeUndefined();
    });
});

describe('the idle plan pins across a character switch', () => {
    test('each character keeps its own loadout and zone pin', async () => {
        // char1 pins a loadout it has and a zone it simmed
        bus.characterId = 'char1';
        await consumablesPanel.reloadIdlePins();
        consumablesPanel.pinIdleLoadout('Bruiser');
        consumablesPanel.pinIdleZone('/actions/combat/jungle|3');
        await settled();
        expect(consumablesPanel._idleLoadoutName).toBe('Bruiser');
        expect(consumablesPanel._idleZoneKey).toBe('/actions/combat/jungle|3');

        // The alt arrives: it must start clean rather than plan against a
        // loadout it does not own and a zone it has never simmed
        bus.characterId = 'char2';
        dataManager.emit('character_switched', {});
        await settled();
        expect(consumablesPanel._idleLoadoutName).toBeNull();
        expect(consumablesPanel._idleZoneKey).toBe('last');

        // and its own choice does not reach back to char1
        consumablesPanel.pinIdleLoadout('Tank');
        consumablesPanel.pinIdleZone('/actions/combat/swamp|0');
        await settled();
        bus.characterId = 'char1';
        dataManager.emit('character_switched', {});
        await settled();
        expect(consumablesPanel._idleLoadoutName).toBe('Bruiser');
        expect(consumablesPanel._idleZoneKey).toBe('/actions/combat/jungle|3');
    });

    test('a legacy bare pin is discarded rather than inherited', async () => {
        store.data.consumablesIdleLoadout = 'MainsLoadout';
        store.data.consumablesIdleZone = '/actions/combat/jungle|5';

        bus.characterId = 'char2';
        dataManager.emit('character_initialized', {});
        await settled();

        expect(consumablesPanel._idleLoadoutName).toBeNull();
        expect(consumablesPanel._idleZoneKey).toBe('last');
        // and the bare key is gone, so it cannot leak onto the next character either
        expect(store.data.consumablesIdleLoadout).toBeUndefined();
        expect(store.data.consumablesIdleZone).toBeUndefined();
    });

    test('a departing character’s slow read does not land on top of a fast switch', async () => {
        // Mirrors consumable-target.test.js's "a read started before a switch
        // does not land on top of the switch": reloadIdlePins() has the same
        // character-scoped-read-across-a-switch shape as loadTarget(), but no
        // generation guard. Two switches close enough together let the older
        // read's storage.get resolve after the newer character's own read has
        // already landed, and — without the guard — silently overwrite the
        // pins with the departed character's values.
        store.data.consumablesIdleLoadout_char1 = 'Bruiser';
        store.data.consumablesIdleLoadout_char2 = 'Tank';

        const { default: mockedStorage } = await import('../../core/storage.js');
        const realGet = mockedStorage.get;
        let releaseDeparting;
        const gate = new Promise((resolve) => {
            releaseDeparting = resolve;
        });
        mockedStorage.get = async (key, name, fallback) => {
            if (key === 'consumablesIdleLoadout_char1') await gate;
            return realGet(key, name, fallback);
        };

        bus.characterId = 'char1';
        const departingLoad = consumablesPanel.reloadIdlePins();

        // Let char1's read reach (and block on) its own storage.get before
        // switching characters out from under it — same technique as the
        // consumable-target.js race test.
        await settled();

        bus.characterId = 'char2';
        await consumablesPanel.reloadIdlePins();
        expect(consumablesPanel._idleLoadoutName).toBe('Tank');

        // Now let char1's stale read land. It must not stomp char2's pin.
        releaseDeparting();
        await departingLoad;
        mockedStorage.get = realGet;

        expect(consumablesPanel._idleLoadoutName).toBe('Tank');
    });

    test('a departing character’s slow sim-rate read does not land on top of a fast switch', async () => {
        // _refreshStoredReadings has the identical shape and hazard as
        // reloadIdlePins above: it re-reads character-scoped state (this time
        // via a single Promise.all) every time the panel is shown, and
        // character_switched's hide()+restore() calls show() again on every
        // switch with no way to cancel a read already in flight.
        store.data.simConsumableRates_char1 = { rate: 'char1-rate' };
        store.data.simConsumableRates_char2 = { rate: 'char2-rate' };

        const { default: mockedStorage } = await import('../../core/storage.js');
        const realGet = mockedStorage.get;
        let releaseDeparting;
        const gate = new Promise((resolve) => {
            releaseDeparting = resolve;
        });
        mockedStorage.get = async (key, name, fallback) => {
            if (key === 'simConsumableRates_char1') await gate;
            return realGet(key, name, fallback);
        };

        bus.characterId = 'char1';
        const departingLoad = consumablesPanel._refreshStoredReadings();
        await settled();

        bus.characterId = 'char2';
        await consumablesPanel._refreshStoredReadings();
        expect(consumablesPanel._simRates).toEqual({ rate: 'char2-rate' });

        releaseDeparting();
        await departingLoad;
        mockedStorage.get = realGet;

        expect(consumablesPanel._simRates).toEqual({ rate: 'char2-rate' });
    });

    test('a rate simulated by an older build is dropped rather than rated against today’s plan', async () => {
        // The engine that produced a rate decides how fast the fight ends, and
        // therefore how fast it eats food. A build that changes the engine must
        // not keep serving its predecessor's appetite as its own
        globalThis.GM_info = { script: { version: '9.9.9' } };
        try {
            store.data.simConsumableRates_char1 = { scriptVersion: '9.9.8', perHour: { '/items/cheese': 5 } };
            store.data.simConsumableRatesByZone_char1 = {
                'old|0': { scriptVersion: '9.9.8', perHour: { '/items/cheese': 5 } },
                'now|0': { scriptVersion: '9.9.9+patch+tal', perHour: { '/items/cheese': 7 } },
            };

            bus.characterId = 'char1';
            await consumablesPanel._refreshStoredReadings();

            expect(consumablesPanel._simRates).toBe(null);
            expect(Object.keys(consumablesPanel._simRatesByZone)).toEqual(['now|0']);
        } finally {
            delete globalThis.GM_info;
        }
    });
});

describe('a sync pull replacing the sim rates under an open panel', () => {
    const announce = async (written) => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        announceSyncPullApplied(written);
        await settled();
        await settled();
    };

    test('re-reads the rates for this character while the panel is open', async () => {
        store.data.simConsumableRates_char1 = { rate: 'before' };
        consumablesPanel.show({ remember: false });
        await settled();
        await settled();
        expect(consumablesPanel._simRates).toEqual({ rate: 'before' });

        store.data.simConsumableRates_char1 = { rate: 'pulled' };
        store.data.simConsumableRatesByZone_char1 = {};
        await announce({ combatExport: ['simConsumableRates_char1'] });

        expect(consumablesPanel._simRates).toEqual({ rate: 'pulled' });
    });

    test('ignores a pull that wrote another character’s rates', async () => {
        store.data.simConsumableRates_char1 = { rate: 'before' };
        consumablesPanel.show({ remember: false });
        await settled();
        await settled();

        store.data.simConsumableRates_char1 = { rate: 'pulled' };
        await announce({ combatExport: ['simConsumableRates_char2'] });

        expect(consumablesPanel._simRates).toEqual({ rate: 'before' });
    });

    test('stops listening once the panel is closed', async () => {
        store.data.simConsumableRates_char1 = { rate: 'before' };
        consumablesPanel.show({ remember: false });
        await settled();
        await settled();
        consumablesPanel.hide({ remember: false });

        store.data.simConsumableRates_char1 = { rate: 'pulled' };
        await announce({ combatExport: ['simConsumableRates_char1'] });

        expect(consumablesPanel._simRates).toEqual({ rate: 'before' });
    });
});

describe('the labyrinth burn trend', () => {
    beforeEach(() => {
        consumablesPanel._tab = 'labyrinth';
    });

    const SUPPLIES = ['/items/basic_torch', '/items/basic_shroud', '/items/basic_beacon'];

    /**
     * @param {Object} fields - Overrides
     * @returns {Object} A ledger record shaped as the run ledger stores them
     */
    const ledgerRun = ({ key, floor = 5, torch = 100, shroud = 2, beacon = 3, trusted = true }) => ({
        key,
        startTrusted: trusted,
        floor,
        left: { torch: 0, shroud: 0, beacon: 0 },
        start: { torch, shroud, beacon },
        spent: { torch, shroud, beacon },
        itemHrids: { torch: '/items/basic_torch', shroud: '/items/basic_shroud', beacon: '/items/basic_beacon' },
        endedAt: 1000,
    });

    /**
     * The lab section's text, with the panel drawn over the given ledger.
     *
     * The runs go in *after* the panel has settled: `restore()` reads the
     * ledger from storage as part of coming up, so anything set before that
     * would be replaced by the empty stored one.
     * @param {Array<Object>} runs - Ledger records, newest first
     * @returns {Promise<string>}
     */
    const draw = async (runs) => {
        consumablesPanel.show();
        await settled();
        consumablesPanel._ledgerRuns = runs;
        consumablesPanel._render();
        return consumablesPanel.bodyEl.textContent;
    };

    /** Every tooltip in the drawn panel, joined — the per-run detail lives there */
    const titles = () =>
        [...consumablesPanel.bodyEl.querySelectorAll('[title]')].map((el) => el.getAttribute('title')).join(' | ');

    beforeEach(() => {
        game.clientData = { itemDetailMap: Object.fromEntries(SUPPLIES.map((h) => [h, {}])) };
        for (const hrid of SUPPLIES) game.items[hrid] = { name: hrid.split('/').pop() };
        game.characterData = {
            characterInfo: { labyrinthTorchCap: 100, labyrinthShroudCap: 4, labyrinthBeaconCap: 5 },
        };
        game.inventory = [];
        consumablesPanel._ledgerRuns = [];
    });

    test('a ledger that cannot be read on a reopen does not size the buys by capacity', async () => {
        const { default: mockedStorage } = await import('../../core/storage.js');
        const { get, tryGet } = mockedStorage;
        const torches = () =>
            consumablesPanel._buyQueues
                .find((q) => q.label === 'Labyrinth')
                .queue.find((line) => line.itemHrid === '/items/basic_torch').count;
        const reopen = async () => {
            consumablesPanel.hide({ remember: false });
            consumablesPanel.show();
            await settled();
            consumablesPanel._tab = 'labyrinth';
            consumablesPanel._render();
        };
        bus.characterId = 'char1';
        store.data.labyrinthRunLedger_char1 = [ledgerRun({ key: 'a', torch: 60 }), ledgerRun({ key: 'b', torch: 80 })];
        try {
            await reopen();
            expect(torches()).toBe(350);

            // How storage answers for a record it cannot read: `get` with the default, `tryGet` with null
            const lost = (key) => key.startsWith('labyrinthRunLedger');
            mockedStorage.get = async (key, name, fallback) => (lost(key) ? fallback : get(key, name, fallback));
            mockedStorage.tryGet = async (key, name) => (lost(key) ? null : tryGet(key, name));
            await reopen();
            expect(torches()).toBe(350);

            // Another character's runs say nothing of this one's: the capacity stands until its own are read
            bus.characterId = 'char2';
            await reopen();
            expect(torches()).toBe(500);
        } finally {
            Object.assign(mockedStorage, { get, tryGet });
            bus.characterId = 'char1';
            consumablesPanel._tab = null;
            delete store.data.labyrinthRunLedger_char1;
        }
    });

    test('the lab restock queue is per-run need times the run target, less what the bag holds', async () => {
        game.inventory = [{ itemHrid: '/items/basic_torch', count: 50, itemLocationHrid: '/item_locations/inventory' }];
        await draw([ledgerRun({ key: 'a', torch: 60 }), ledgerRun({ key: 'b', torch: 80 })]);
        const queue = () => consumablesPanel._buyQueues.find((q) => q.label === 'Labyrinth').queue;
        // Measured: torches average 70 a run, shrouds 2, beacons 3; five runs, 50 torches held
        expect(queue()).toEqual([
            { itemHrid: '/items/basic_torch', count: 300, onOrder: 0 },
            { itemHrid: '/items/basic_shroud', count: 10, onOrder: 0 },
            { itemHrid: '/items/basic_beacon', count: 15, onOrder: 0 },
        ]);

        // Full capacity (100/4/5 a run) ignores the ledger
        settings.values.consumables_labPerRunBasis = 'capacity';
        consumablesPanel._buyQueues = [];
        consumablesPanel._render();
        expect(queue()).toEqual([
            { itemHrid: '/items/basic_torch', count: 450, onOrder: 0 },
            { itemHrid: '/items/basic_shroud', count: 20, onOrder: 0 },
            { itemHrid: '/items/basic_beacon', count: 25, onOrder: 0 },
        ]);
        delete settings.values.consumables_labPerRunBasis;
    });

    test('the burn line reads every trusted run, not just the five the plan uses', async () => {
        // Six runs: the plan slices five, the trend must not
        const text = await draw(Array.from({ length: 6 }, (_, i) => ledgerRun({ key: `r${i}`, torch: 60 })));
        expect(text).toContain('Burn per run:');
        expect(titles()).toContain('6 runs watched from the door');
    });

    test('the torch trend is per floor, so a short run and a deep one compare', async () => {
        const text = await draw([
            ledgerRun({ key: 'a', torch: 120, floor: 6 }),
            ledgerRun({ key: 'b', torch: 40, floor: 2 }),
            ledgerRun({ key: 'c', torch: 80, floor: 4 }),
        ]);
        expect(text).toContain('Torches per floor:');
        // All three are 20 per floor despite spending 120, 40 and 80
        expect(text).toContain('20.0');
    });

    test('untrusted runs are left out of both lines', async () => {
        const text = await draw([
            ledgerRun({ key: 'a', torch: 300, floor: 6 }),
            ledgerRun({ key: 'b', torch: 12, floor: 6, trusted: false }),
        ]);
        // One run, at 50 per floor — the untrusted 2/floor run would have
        // halved it, which is the 350-reads-as-106 mistake in miniature
        expect(titles()).toContain('1 run watched from the door');
        expect(text).toContain('50.0');
    });

    test('too few runs for a shape says so instead of drawing one', async () => {
        const text = await draw([ledgerRun({ key: 'a', torch: 100, floor: 5 })]);
        expect(text).toContain('Torches per floor:');
        expect(text).toContain('1 run so far');
        expect(text).not.toContain('▄');
    });

    test('a sparkline appears once there are three readings', async () => {
        const text = await draw([
            ledgerRun({ key: 'a', torch: 100, floor: 5 }),
            ledgerRun({ key: 'b', torch: 50, floor: 5 }),
            ledgerRun({ key: 'c', torch: 75, floor: 5 }),
        ]);
        expect(text).not.toContain('runs so far');
        expect(text).toMatch(/[▁▂▃▄▅▆▇█]{3}/);
    });

    test('the left-over line reads only runs watched from the door to the end', async () => {
        // A run seen once at the door and closed by the next run's arrival
        // left what it carried in on the record; so did a run joined part-way
        // on the restocked pile. Neither is what a run left over.
        const carried = { torch: 100, shroud: 4, beacon: 5 };
        const withLeft = (fields, left) => ({ ...ledgerRun(fields), left });
        const text = await draw([
            { ...withLeft({ key: 'a', torch: 0 }, carried), endedByInference: true },
            withLeft({ key: 'b' }, { torch: 16, shroud: 1, beacon: 0 }),
            withLeft({ key: 'c', torch: 0, trusted: false }, carried),
            withLeft({ key: 'd' }, { torch: 7, shroud: 3, beacon: 2 }),
        ]);
        expect(text).toContain('Left over after the last 2 runs (newest first):');
        expect(text).toContain('16, 7');
        expect(text).not.toContain('100, 16');
    });

    test('an empty ledger draws neither line', async () => {
        const text = await draw([]);
        expect(text).not.toContain('Burn per run:');
        expect(text).not.toContain('Torches per floor:');
    });

    test('a ledger of nothing but untrusted runs draws neither line', async () => {
        const text = await draw([ledgerRun({ key: 'a', trusted: false })]);
        expect(text).not.toContain('Burn per run:');
        expect(text).not.toContain('Torches per floor:');
    });

    test('the rush-floor verdict is dropped on a switch rather than judging the new character', async () => {
        // char1 has a pool of recorded fights; char2 has never recorded one, so
        // the verdict has nothing to speak from and must say nothing
        store.data.labyrinthFightRecorder_char1 = [
            { outcome: 'loss', remainderFraction: 0.08, fingerprint: 'g1' },
            { outcome: 'loss', remainderFraction: 0.1, fingerprint: 'g1' },
        ];
        consumablesPanel._labFightAttempts = null;
        consumablesPanel._labFightAttemptsOwner = null;

        await draw([ledgerRun({ key: 'a' })]);
        // The pool is read lazily on the first draw; the line lands on the next
        await settled();
        consumablesPanel._render();
        expect(consumablesPanel.bodyEl.textContent).toContain('Rush floor:');

        bus.characterId = 'char2';
        consumablesPanel._ledgerRuns = [];
        consumablesPanel._render();
        await settled();
        consumablesPanel._render();

        expect(consumablesPanel.bodyEl.textContent).not.toContain('Rush floor:');
    });

    test('shrouded rooms per floor: whole floors only, the count of floors beside each, no data is not zero', async () => {
        const whole = (shrouds, beacons = 0) => ({
            shrouds,
            beacons,
            spent: { shroud: 0, beacon: 0 },
            partial: false,
        });
        const withFloors = (key, floors) => ({ ...ledgerRun({ key }), floors });
        const none = await draw([ledgerRun({ key: 'a' })]);
        expect(none).toContain('Shrouded rooms per floor:');
        expect(none).toContain('no data yet');

        const text = await draw([
            withFloors('a', { 3: whole(1, 2), 4: { ...whole(9), partial: true } }),
            withFloors('b', { 3: whole(2, 1) }),
        ]);
        expect(text).toContain('F3 1.5 shrouded, 1.5 beacons (2)');
        expect(text).not.toContain('F4');
    });

    describe('do extra beacons pay', () => {
        const TOKEN = '/items/labyrinth_token';
        const BOX = '/items/purdoras_box_combat';
        const DAY = 86_400_000;
        const run = (day, beacons, tokens) => ({
            ...ledgerRun({ key: new Date(day * DAY).toISOString() }),
            endedAt: (day + 1) * DAY,
            floors: {
                11: {
                    shrouds: 0,
                    beacons,
                    spent: { shroud: 0, beacon: beacons },
                    partial: false,
                    gain: { loot: { [TOKEN]: tokens, [BOX]: 1 }, torch: 10, chests: 6, planned: beacons },
                },
            },
        });
        const runs = Array.from({ length: 18 }, (_, i) => run(20000 - i, 2 + (i % 2), (i % 2 ? 60 : 20) + (i % 3)));
        const block = () => consumablesPanel.bodyEl.querySelector('.mwi-lab-beacon-payoff');
        const ledger = { recording: true };
        let previousBridge;
        const calculator = (over = {}) => ({
            isInitialized: true,
            initialize: vi.fn(async () => true),
            resolveLabyrinthValue: () => ({ value: 1000 }),
            calculateExpectedValue: () => ({ expectedValue: 5000, missingCount: 0, drops: [] }),
            ...over,
        });
        beforeEach(() => {
            previousBridge = window.Toolasha;
            ledger.recording = true;
            window.Toolasha = {
                Market: { expectedValueCalculator: calculator() },
                Combat: { labyrinthRunLedger: { isRecording: () => ledger.recording } },
            };
            for (const hrid of SUPPLIES) game.prices[hrid] = { ask: 100, bid: 90 };
        });
        afterEach(() => {
            window.Toolasha = previousBridge;
            consumablesPanel._beaconDetails = false;
            consumablesPanel._evFailed = false;
            bus.gameMode = 'standard';
            delete settings.values.labyrinthRunLedger;
            delete store.data.labyrinthRunLedger_char1;
        });

        test('nothing recorded yet says what is needed', async () => {
            await draw([ledgerRun({ key: 'a' })]);
            expect(block().textContent).toContain('Nothing recorded yet.');
            expect(block().querySelector('button')).toBeNull();
        });

        test('the verdict is text on screen, and a press shows the figures', async () => {
            await draw(runs);
            expect(block().textContent).toContain('Floor 11: starting with 3 beacons instead of 2 gained about +');
            expect(block().textContent).toContain('over 9 and 9 runs: worth it.');
            expect(block().textContent).not.toContain('Runs by starting beacons');
            block().querySelector('button').click();
            expect(block().textContent).toContain('Runs by starting beacons: 2 (9 runs), 3 (9 runs)');
            expect(block().textContent).toContain('Beacons +1.0');
            expect(block().querySelectorAll('[title]')).toHaveLength(0);
        });

        test('a price that is only an estimate is said', async () => {
            await draw(runs);
            expect(block().textContent).not.toContain('estimates');
            game.prices[SUPPLIES[2]] = { ask: 100, bid: 90, askEstimated: true };
            consumablesPanel._render();
            expect(block().textContent).toContain('Some of these prices are estimates');
        });

        test('floors with one count only, and the floors left out, are said', async () => {
            const partial = run(20001, 3, 1);
            partial.floors[11].partial = true;
            const old = run(20002, 3, 1);
            delete old.floors[11].gain;
            await draw([old, partial, run(20000, 3, 60)]);
            expect(block().textContent).toContain('Floor 11: only one starting beacon count used on each floor so far');
            block().querySelector('button').click();
            expect(block().textContent).toContain('Floors left out: 1 not watched from the first room');
            expect(block().textContent).toContain('1 recorded without loot');
        });

        test('a calculator that is not up yet is started once, and gives no verdict', async () => {
            const cold = calculator({ isInitialized: false, initialize: vi.fn(() => new Promise(() => {})) });
            window.Toolasha.Market.expectedValueCalculator = cold;
            consumablesPanel._evStarting = false;
            await draw(runs);
            consumablesPanel._render();
            expect(block().textContent).toContain('prices are still loading.');
            expect(block().textContent).not.toContain('has no price');
            expect(cold.initialize).toHaveBeenCalledTimes(1);
            // Up, and announced: the verdict is drawn without waiting for the next tick
            cold.isInitialized = true;
            for (const handler of bus.handlers.expected_value_initialized) handler({});
            expect(block().textContent).toContain('worth it.');
            consumablesPanel._evStarting = false;
        });

        test('a calculator that will not start is a missing price, not a wait', async () => {
            const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
            const dead = calculator({
                isInitialized: false,
                initialize: vi.fn(async () => Promise.reject(new Error('x'))),
            });
            window.Toolasha.Market.expectedValueCalculator = dead;
            await draw(runs);
            await settled();
            consumablesPanel._render();
            expect(block().textContent).toContain('something gained or used has no price');
            spy.mockRestore();
        });

        test('supplies are priced at the ask', async () => {
            for (const hrid of SUPPLIES) game.prices[hrid] = { ask: 700, bid: 90 };
            await draw(runs);
            expect(block().textContent).toContain('for 700 more in supplies');
        });

        test('an Iron Cow gets no verdict off what its supplies sell for, and still sees the counts', async () => {
            bus.gameMode = 'ironcow';
            await draw(runs);
            expect(block().textContent).toContain('no verdict, as an Iron Cow cannot buy');
            expect(block().textContent).not.toContain('worth it');
            block().querySelector('button').click();
            expect(block().textContent).toContain('Beacons +1.0');
        });

        test('a ledger switched off, or on but not recording, is said with and without floors on record', async () => {
            const off = 'the run ledger is switched off. Turn on "record what each run leaves unspent" in settings';
            const reload = 'the run ledger is switched on but not recording yet. Reload the page.';
            for (const held of [[ledgerRun({ key: 'a' })], runs]) {
                ledger.recording = true;
                settings.values.labyrinthRunLedger = false;
                await draw(held);
                expect(block().textContent).toContain(off);
                expect(block().textContent).not.toContain('Nothing recorded yet');
                settings.values.labyrinthRunLedger = true;
                ledger.recording = false;
                consumablesPanel._render();
                expect(block().textContent).toContain(reload);
                // While the features are still starting, the ledger may only be next in line
                window.Toolasha.Core = { featureRegistry: { isStartupComplete: () => false } };
                consumablesPanel._render();
                expect(block().textContent).not.toContain('not being recorded');
                delete window.Toolasha.Core;
            }
        });

        test('a run that ends while the panel is open is read in, and only for this character', async () => {
            store.data.labyrinthRunLedger_char1 = runs.slice(1);
            await draw(runs.slice(1));
            expect(block().textContent).toContain('over 8 and 8 runs');
            store.data.labyrinthRunLedger_char1 = runs;
            const told = async (key) => {
                for (const handler of bus.handlers.labyrinth_run_recorded) handler({ key });
                await settled();
            };
            await told('labyrinthRunLedger_char2');
            expect(block().textContent).toContain('over 8 and 8 runs');
            await told('labyrinthRunLedger_char1');
            expect(block().textContent).toContain('over 9 and 9 runs');
        });
    });

    test('the rush-floor verdict refuses one stale gear cohort against current snapshots', async () => {
        const previousBridge = window.Toolasha;
        window.Toolasha = {
            Combat: {
                loadoutSnapshot: { snapshotsReady: true },
                labyrinthClearRate: { _snapshotContentFingerprint: () => 'gear-b' },
            },
        };
        try {
            consumablesPanel._labFightAttempts = Array.from({ length: 14 }, () => ({
                outcome: 'death',
                complete: true,
                monsterMaxHp: 100,
                monsterHpEnd: 8,
                fingerprint: 'gear-a',
            }));
            consumablesPanel._labFightAttemptsOwner = 'char1';

            const text = await draw([
                ledgerRun({ key: 'a', torch: 20 }),
                ledgerRun({ key: 'b', torch: 20 }),
                ledgerRun({ key: 'c', torch: 20 }),
            ]);

            expect(text).toContain('Rush floor:');
            expect(text).toContain('no fights recorded on your current build yet');
            expect(text).toContain('Burn per run:');
        } finally {
            if (previousBridge === undefined) delete window.Toolasha;
            else window.Toolasha = previousBridge;
        }
    });

    test('the rush-floor verdict uses the current fingerprint through its Combat bridge', async () => {
        const previousBridge = window.Toolasha;
        const fingerprint = vi.fn(function () {
            return this.currentGear;
        });
        window.Toolasha = {
            Combat: {
                loadoutSnapshot: { snapshotsReady: true },
                labyrinthClearRate: { currentGear: 'gear-a', _snapshotContentFingerprint: fingerprint },
            },
        };
        try {
            consumablesPanel._labFightAttempts = Array.from({ length: 14 }, () => ({
                outcome: 'death',
                complete: true,
                monsterMaxHp: 100,
                monsterHpEnd: 8,
                fingerprint: 'gear-a',
                rules: stampFor(afterPatchData()),
            }));
            game.clientData = { ...game.clientData, ...afterPatchData() };
            // All but six are from before a level-up
            consumablesPanel._labFightAttempts.forEach((attempt, i) => {
                attempt.fingerprint = i < 6 ? 'gear-a' : 'gear-old';
            });
            consumablesPanel._labFightAttemptsOwner = 'char1';

            const text = await draw([
                ledgerRun({ key: 'a', torch: 20 }),
                ledgerRun({ key: 'b', torch: 20 }),
                ledgerRun({ key: 'c', torch: 20 }),
            ]);

            expect(fingerprint).toHaveBeenCalled();
            expect(text).toContain('lowering the rush floor is supported');
        } finally {
            if (previousBridge === undefined) delete window.Toolasha;
            else window.Toolasha = previousBridge;
        }
    });

    test('the rush-floor verdict leaves out losses from before a patch, and says so', async () => {
        const previousBridge = window.Toolasha;
        window.Toolasha = {
            Combat: {
                loadoutSnapshot: { snapshotsReady: true },
                labyrinthClearRate: { _snapshotContentFingerprint: () => 'gear-a' },
            },
        };
        try {
            game.clientData = { ...game.clientData, ...afterPatchData() };
            consumablesPanel._labFightAttempts = Array.from({ length: 14 }, () => ({
                outcome: 'death',
                complete: true,
                monsterMaxHp: 100,
                monsterHpEnd: 8,
                fingerprint: 'gear-a',
                rules: stampFor(beforePatchData()),
            }));
            consumablesPanel._labFightAttemptsOwner = 'char1';

            const text = await draw([
                ledgerRun({ key: 'a', torch: 20 }),
                ledgerRun({ key: 'b', torch: 20 }),
                ledgerRun({ key: 'c', torch: 20 }),
            ]);

            expect(text).not.toContain('lowering the rush floor is supported');
            expect(text).toContain('14 fights from before the patch not counted');
        } finally {
            if (previousBridge === undefined) delete window.Toolasha;
            else window.Toolasha = previousBridge;
        }
    });

    test.each([
        ['no Combat bridge', undefined],
        ['no fingerprint method', { Combat: { loadoutSnapshot: { snapshotsReady: true }, labyrinthClearRate: {} } }],
        [
            'snapshots still loading',
            {
                Combat: {
                    loadoutSnapshot: { snapshotsReady: false },
                    labyrinthClearRate: { _snapshotContentFingerprint: () => 'gear-b' },
                },
            },
        ],
    ])('the rush-floor verdict refuses unverified gear when %s', async (_case, bridge) => {
        const previousBridge = window.Toolasha;
        if (bridge === undefined) delete window.Toolasha;
        else window.Toolasha = bridge;
        try {
            consumablesPanel._labFightAttempts = Array.from({ length: 14 }, () => ({
                outcome: 'death',
                complete: true,
                monsterMaxHp: 100,
                monsterHpEnd: 8,
                fingerprint: 'gear-a',
            }));
            consumablesPanel._labFightAttemptsOwner = 'char1';

            const text = await draw([
                ledgerRun({ key: 'a', torch: 20 }),
                ledgerRun({ key: 'b', torch: 20 }),
                ledgerRun({ key: 'c', torch: 20 }),
            ]);

            expect(text).toContain('current build could not be checked');
            expect(text).not.toContain('lowering the rush floor is supported');
            expect(text).toContain('Burn per run:');
        } finally {
            if (previousBridge === undefined) delete window.Toolasha;
            else window.Toolasha = previousBridge;
        }
    });
});

describe('the dungeon run history is read after startup', () => {
    const clear = (name) => ({ dungeonName: name, duration: 300000, result: 'clear' });
    let open;
    let pending;

    /** Hold the gate and start the deferred read, as loadSettings does at import */
    const startHeld = () => {
        background.gate = new Promise((resolve) => {
            open = resolve;
        });
        pending = consumablesPanel._loadDungeonHistoryLater();
    };
    const release = async () => {
        open();
        background.gate = null;
        await pending;
    };

    afterEach(() => {
        background.gate = null;
        delete store.data.allRuns;
    });

    test('loadSettings does not read it, and the held read then fills it', async () => {
        store.data.allRuns = [clear('Den')];
        background.gate = new Promise((resolve) => {
            open = resolve;
        });
        await consumablesPanel.loadSettings();
        expect(consumablesPanel._dungeonHistory).toEqual([]);

        open();
        background.gate = null;
        await vi.waitFor(() => expect(consumablesPanel._dungeonHistory).toEqual([clear('Den')]));
    });

    test('a panel refresh that landed first is not overwritten by the older held read', async () => {
        store.data.allRuns = [clear('Old')];
        startHeld();
        store.data.allRuns = [clear('New')];
        await consumablesPanel._refreshStoredReadings();
        store.data.allRuns = [clear('Old')];

        await release();
        expect(consumablesPanel._dungeonHistory).toEqual([clear('New')]);
    });

    test('an unreadable history leaves the held one, rather than emptying it', async () => {
        consumablesPanel._dungeonHistory = [clear('Den')];
        delete store.data.allRuns;
        startHeld();

        await release();
        expect(consumablesPanel._dungeonHistory).toEqual([clear('Den')]);
    });
});

describe('folded header status line', () => {
    const line = () => consumablesPanel.panel.querySelector('.toolasha-minimize-summary');

    beforeEach(() => {
        vi.useFakeTimers();
        consumablesPanel.show({ remember: false });
    });

    afterEach(() => {
        consumablesPanel.hide({ remember: false });
        vi.useRealTimers();
    });

    test('names the soonest run-out of the drawn sections and counts it down while folded', () => {
        const now = Date.now();
        consumablesPanel._runOutSections = [
            { at: now, secondsLeft: 3 * 3600, name: 'Donut' },
            { at: now, secondsLeft: 3 * 3600 + 12 * 60, name: 'Tea' },
        ];
        expect(line().style.display).toBe('none');
        // The tick re-reads stock (covered below); this one pins the countdown of what was drawn
        vi.spyOn(consumablesPanel, '_refreshRunOuts').mockImplementation(() => {});
        consumablesPanel.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('Donut runs out in 3h');
        vi.advanceTimersByTime(3600 * 1000);
        consumablesPanel.minimizeCtl.refreshSummary();
        expect(line().textContent).toBe('Donut runs out in 2h');
        expect(consumablesPanel.panel.textContent).not.toContain('could not be drawn');
    });

    test('stock topped up while folded moves the run-out on the tick, without drawing the body', () => {
        consumablesPanel._tab = 'combat';
        let secondsLeft = 3600;
        vi.spyOn(consumablesPanel, '_players').mockImplementation(() => [
            { forecasts: [{ name: 'Donut', secondsLeft, rateKnown: true }], isCurrent: true },
        ]);
        consumablesPanel._runOutSections = [{ at: Date.now(), secondsLeft: 3600, name: 'Donut' }];
        consumablesPanel.minimizeCtl.setCollapsed(true);
        const render = vi.spyOn(consumablesPanel, '_render');
        expect(line().textContent).toBe('Donut runs out in 1h');
        secondsLeft = 5 * 3600;
        vi.advanceTimersByTime(5000);
        expect(line().textContent).toBe('Donut runs out in 5h');
        expect(render).not.toHaveBeenCalled();
    });

    test('a fold with nothing measured says nothing, not that the stock is enough', () => {
        consumablesPanel._tab = 'labyrinth';
        consumablesPanel._render({ force: true });
        consumablesPanel.minimizeCtl.setCollapsed(true);
        expect(line().style.display).toBe('none');
        expect(line().textContent).toBe('');
        consumablesPanel._runOutSections = null;
        expect(consumablesPanel._minimizedSummary()).toBeNull();
    });

    test('a render collects the sections afresh and a throwing read shows nothing', () => {
        consumablesPanel._runOutSections = [{ at: Date.now(), secondsLeft: 60, name: 'Stale' }];
        consumablesPanel._render({ force: true });
        expect(consumablesPanel._runOutSections.some((s) => s.name === 'Stale')).toBe(false);
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(consumablesPanel, '_minimizedSummary').mockImplementation(() => {
            throw new Error('boom');
        });
        consumablesPanel.minimizeCtl.setCollapsed(true);
        expect(line().style.display).toBe('none');
        errors.mockRestore();
    });
});

describe('the header gear under a finger', () => {
    test('is at least 28px each way', () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        consumablesPanel._header();
        const gear = consumablesPanel.buySettingsButton;
        expect([gear.style.minWidth, gear.style.minHeight]).toEqual(['28px', '28px']);
        vi.unstubAllGlobals();
    });
});

describe('"Plan these" on an Iron Cow', () => {
    /** `[hrid, held, per second]`; no rate is an item nobody has measured */
    const eat = (rows) => {
        game.latest = { durationSeconds: 600, players: [{ name: 'Me', isCurrentPlayer: true }] };
        game.inventory = [...new Map(rows)].map(([name, held]) => ({ itemHrid: `/items/${name}`, count: held }));
        game.statsByName = {
            Me: {
                consumableBreakdown: rows.map(([name, held, rate]) => ({
                    itemHrid: `/items/${name}`,
                    itemName: name,
                    currentCount: held,
                    inventoryAmount: held,
                    consumptionRate: rate,
                })),
            },
        };
        for (const [name] of rows) game.items[`/items/${name}`] = { name };
    };
    const short = (held = 10, rate = 0.001) =>
        Math.ceil((rate * 86400 * consumablesPanel.target.seconds) / 86400) - held;
    const button = () => consumablesPanel.panel.querySelector('[data-plan-shortfalls]');
    const note = () => consumablesPanel.panel.querySelector('[data-plan-note]')?.textContent;
    let calls;
    let opened;
    let handed;
    let answer;
    let available;

    beforeEach(() => {
        bus.gameMode = 'ironcow';
        calls = [];
        opened = 0;
        available = true;
        const planned = new Set();
        answer = (hrid) => {
            const added = !planned.has(hrid);
            planned.add(hrid);
            return { added, covers: true, paused: false };
        };
        window.Toolasha = {
            Guild: {
                craftPlannerHandoff: {
                    isAvailable: () => available,
                    planStock: async (hrid, count) => {
                        calls.push([hrid, count]);
                        return answer(hrid);
                    },
                    open: (line) => {
                        opened += 1;
                        handed = line;
                    },
                },
            },
        };
    });
    afterEach(() => {
        bus.gameMode = 'standard';
        consumablesPanel._planNote = null;
        delete window.Toolasha.Guild;
    });

    const tea = ['tea', 10, 0.001];
    test.each([
        ['short', [tea], {}, () => [['/items/tea', short()]], 'Added 1 to the Craft Planner.'],
        ['not short', [['tea', 1e9, 0.001]], {}, () => [], 'Nothing short.'],
        [
            'unrated',
            [tea, ['pie', 0, null]],
            {},
            () => [['/items/tea', short()]],
            'Added 1 to the Craft Planner. 1 left out: no use rate yet.',
        ],
        ['no recipe', [tea], { reply: () => ({ unmade: true }) }, () => [['/items/tea', short()]], 'No recipe: tea.'],
        ['two rows of one item', [tea, tea], {}, () => [['/items/tea', 2 * short()]], 'Added 1 to the Craft Planner.'],
        [
            'pressed twice',
            [tea],
            { presses: 2 },
            () => [
                ['/items/tea', short()],
                ['/items/tea', short()],
            ],
            '1 already in the Craft Planner.',
        ],
        [
            'raised',
            [tea],
            { reply: () => ({ added: false, raised: true, covers: true }) },
            () => [['/items/tea', short()]],
            'Raised 1 in the Craft Planner.',
        ],
        [
            'already planned for fewer',
            [tea],
            { reply: () => ({ added: false, covers: false }) },
            () => [['/items/tea', short()]],
            'Planned for fewer, so change the number there: tea.',
        ],
        ['not saved', [tea], { reply: () => null }, () => [['/items/tea', short()]], 'Not saved, press again: tea.'],
    ])('%s', async (_name, rows, { reply, presses = 1 }, expected, said) => {
        eat(rows);
        if (reply) answer = reply;
        consumablesPanel.show();

        for (let i = 0; i < presses; i++) {
            button().click();
            await settled();
        }

        expect(calls).toEqual(expected());
        expect(note()).toBe(said);
    });

    test.each([
        ['another character', () => (bus.gameMode = 'standard')],
        ['with the planner off', () => (available = false)],
    ])('is not offered to %s', (_name, change) => {
        eat([tea]);
        change();
        consumablesPanel.show();

        expect(button()).toBe(null);
    });

    test('the planner is handed the result line, which names the planner once', async () => {
        eat([tea, ['jam', 10, 0.001], ['pie', 0, null]]);
        answer = (hrid) => ({ added: hrid === '/items/tea', raised: hrid === '/items/jam', covers: true });
        consumablesPanel.show();

        button().click();
        await settled();

        expect(handed).toBe('Added 1 to the Craft Planner. Raised 1 there. 1 left out: no use rate yet.');
        expect(note()).toBe(handed);
    });

    test('a press counts the stock as it is now, and its line shows with a dropdown focused', async () => {
        eat([tea]);
        consumablesPanel.show();
        const dropdown = consumablesPanel.bodyEl.appendChild(document.createElement('select'));
        dropdown.focus();
        // Cooked since the panel was last drawn
        game.inventory = [{ itemHrid: '/items/tea', count: 60 }];

        button().click();
        await settled();

        expect(calls).toEqual([['/items/tea', short(60)]]);
        expect(note()).toBe('Added 1 to the Craft Planner.');
    });

    test('a character switch during the save asks for nothing more and opens nothing', async () => {
        eat([tea, ['pie', 0, 0.001]]);
        answer = () => {
            bus.characterId = 'char2';
            return { added: true, covers: true };
        };
        consumablesPanel.show();

        button().click();
        await settled();

        expect(calls).toHaveLength(1);
        expect(opened).toBe(0);
        expect(consumablesPanel._planNote).toBe(null);
    });
});
