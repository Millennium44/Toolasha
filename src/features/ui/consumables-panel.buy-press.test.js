/** @vitest-environment happy-dom
 *
 * The Buy-all walk's Buy button: the primary slot alternates Next and Buy, the Bulk Sell Assistant's
 * Next/Confirm in reverse. Buy presses the game's own confirm for a press of the player's, only while
 * the open form is a buy form for exactly the item and quantity the step queued, and only once per step.
 *
 * Modal fixtures follow the Bulk Sell tests: the game's header, a quantity row, an icon, a confirm
 * button with no `Button_buy` class (the label is all it has), and a close button. Each confirm has a
 * React fiber with its own `onClick`, which is how the walk presses it; a DOM click on it is the
 * player's own press.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: {} }));
const game = vi.hoisted(() => ({
    items: {},
    prices: {},
    mode: 'standard',
    listings: [],
    inventory: [],
    connected: true,
    droppedAt: null,
}));
const settings = vi.hoisted(() => ({ values: {}, listeners: {} }));
const bus = vi.hoisted(() => ({ characterId: 'char1', handlers: {} }));
const notices = vi.hoisted(() => ({ handlers: [] }));

vi.mock('../../utils/background-work.js', () => ({ runInBackground: async (_name, work) => work() }));
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) => settings.values[key] ?? true,
        getSettingValue: (key, fallback) =>
            settings.values[key] ?? (String(key).startsWith('market_') ? fallback : 'compact'),
        setSetting: () => {},
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, _name, fallback = null) => store.data[key] ?? fallback,
        set: async (key, value) => {
            store.data[key] = value;
            return true;
        },
        delete: async () => true,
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
        getActionDetails: () => null,
        getInventory: () => game.inventory,
        getMarketListings: () => game.listings,
        getEquipment: () => new Map(),
        getInitClientData: () => null,
        getCurrentActions: () => [],
        characterData: null,
        getSkills: () => [],
        getCurrentCharacterId: () => bus.characterId,
        getCurrentCharacterGameMode: () => game.mode,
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
vi.mock('../../core/connection-state.js', () => ({
    default: {
        isConnected: () => game.connected,
        get lastDisconnectedAt() {
            return game.droppedAt;
        },
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: (hrid) => game.prices[hrid] || {},
    getItemPriceInfo: (hrid) => ({ price: game.prices[hrid]?.ask ?? null, estimated: false }),
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({ initialize: () => {}, setQuantity: () => {} }),
}));
vi.mock('../../utils/order-book.js', () => ({ estimateFillSeconds: () => null }));
vi.mock('./consumables-shopping-list.js', () => ({ openShoppingList: () => {} }));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLatestData: () => null } }));
vi.mock('../combat-stats/combat-stats-calculator.js', () => ({
    valueOfLoot: () => ({ ask: 0, bid: 0, value: 0 }),
    calculatePlayerStats: () => ({}),
}));
vi.mock('../../utils/server-notices.js', () => ({
    SALE_REFUSAL_KEYS: ['errorNotification.orderNotFulfilled', 'errorNotification.requestSpamProtection'],
    onServerNotice: (handler) => {
        notices.handlers.push(handler);
        return () => {
            notices.handlers = notices.handlers.filter((h) => h !== handler);
        };
    },
}));

const { consumablesPanel } = await import('./consumables-panel.js');
const { _resetCaches } = await import('../../utils/panel-geometry.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { buildFilledBuyUncollected, buildRestingBuy, buildListingsUpdated } =
    await import('../../__fixtures__/wire/market.js');

const PEACH = '/items/peach_gummy';
const STAR = '/items/star_fruit_gummy';
const shortfall = [
    { itemHrid: PEACH, count: 5 },
    { itemHrid: STAR, count: 3 },
];

let gameClicks = 0;
/** Confirms reached by a DOM click (the player's) and through React (ours) */
let domClicks = 0;
let reactPresses = 0;
let closeClicks = 0;
let shortcuts;

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const widget = () => document.getElementById('toolasha-lab-buy-next');
const mainEl = () => document.querySelector('.toolasha-lab-buy-next-main');
const mainLabel = () => mainEl()?.textContent || '';
const inlineBtn = () => document.querySelector('.toolasha-consumables-inline-next');
const toasts = () => document.body.textContent;

/** Give a confirm button the two ways it can be pressed: its DOM listener and its React `onClick` */
const wireConfirm = (button, seen = () => {}) => {
    const press = () => {
        gameClicks++;
        seen(button.textContent);
    };
    button.addEventListener('click', () => {
        domClicks++;
        press();
    });
    let root = document.getElementById('root');
    if (!root) {
        root = document.createElement('div');
        root.id = 'root';
        root._reactRootContainer = { current: { child: null } };
        document.body.appendChild(root);
    }
    const onClick = () => {
        reactPresses++;
        press();
    };
    const top = root._reactRootContainer.current;
    top.child = { stateNode: button, memoizedProps: { onClick }, sibling: top.child, return: top };
};

/** The game's answer: a new buy listing, as `market_listings_updated` carries it */
let listingId = 0;
const buyRow = (itemHrid = PEACH, quantity = 5, extra = {}) =>
    buildFilledBuyUncollected({
        id: ++listingId,
        itemHrid,
        orderQuantity: quantity,
        filledQuantity: quantity,
        unclaimedItemCount: quantity,
        ...extra,
    });
const answer = (...rows) => {
    game.listings = [...game.listings, ...rows];
    dataManager.emit('market_listings_updated', buildListingsUpdated(rows));
};
const closeForm = () => document.querySelector('.Modal_modalContainer__abc')?.remove();
const holds = (itemHrid, count) => {
    game.inventory = [{ itemHrid, count, itemLocationHrid: '/item_locations/inventory' }];
    dataManager.emit('items_updated', {});
};

/** A buy modal as the game draws it */
const openModal = ({
    item = 'peach_gummy',
    qty = 5,
    header = 'Buy Now',
    label = 'Buy Now',
    disabled = false,
    enhancement = null,
} = {}) => {
    const modal = document.createElement('div');
    modal.className = 'Modal_modalContainer__abc';
    modal.innerHTML =
        `<div class="MarketplacePanel_header__x">${header}</div>` +
        `<div><svg><use href="/static/media/items.svg#${item}"></use></svg></div>` +
        (enhancement === null
            ? ''
            : `<div><div>Enhancement Level</div><div><input value="${enhancement}"></div></div>`) +
        `<div class="MarketplacePanel_quantityInputs__y"><input value="${qty}"></div>` +
        `<button class="Button_button__1Fe9z"${disabled ? ' disabled' : ''}>${label}</button>` +
        '<button class="Modal_closeButton__z">x</button>';
    wireConfirm(modal.querySelector('.Button_button__1Fe9z'));
    modal.querySelector('.Modal_closeButton__z').addEventListener('click', () => {
        closeClicks++;
        modal.remove();
    });
    document.body.appendChild(modal);
    return modal;
};
const confirmButton = () => document.querySelector('.Modal_modalContainer__abc .Button_button__1Fe9z');

/** Start the walk from the inline row, then let the form open and be seen */
const startWalk = async ({ queue = shortfall, modal = {} } = {}) => {
    consumablesPanel.show();
    await tick();
    consumablesPanel._registerBuyQueue('Combat', queue);
    consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
    inlineBtn().click();
    await tick(400);
    if (modal) openModal(modal);
    // The form is seen, then the Buy button is held off for its arm delay
    await tick(200);
    await tick(600);
};

beforeEach(async () => {
    vi.useFakeTimers();
    store.data = {};
    settings.values = {};
    game.mode = 'standard';
    game.items = { [PEACH]: { name: 'Peach Gummy' }, [STAR]: { name: 'Star Fruit Gummy' } };
    game.prices = { [PEACH]: { ask: 100, bid: 99 }, [STAR]: { bid: 50 } };
    gameClicks = 0;
    domClicks = 0;
    reactPresses = 0;
    game.listings = [];
    game.inventory = [];
    game.connected = true;
    game.droppedAt = null;
    closeClicks = 0;
    notices.handlers = [];
    bus.characterId = 'char1';
    shortcuts = {
        clickInstantActionButton: vi.fn(() => Promise.resolve()),
        clickListingButton: vi.fn(() => Promise.resolve()),
    };
    window.Toolasha = { Market: { marketplaceShortcuts: shortcuts } };
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    consumablesPanel._tab = null;
    consumablesPanel._buyQueues = [];
    consumablesPanel._dropBuyWalk();
    consumablesPanel._buyWidgetHidden = false;
    consumablesPanel._buySettingsOpen = false;
    consumablesPanel.hide({ remember: false });
    _resetCaches();
});

afterEach(() => {
    consumablesPanel._dropBuyWalk();
    consumablesPanel.hide({ remember: false });
    document.body.innerHTML = '';
    delete window.Toolasha;
    vi.useRealTimers();
});

describe('the walk button alternates Next and Buy', () => {
    test('opening, then Buy, then one confirm press, then Next when the form closes', async () => {
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        // The form is being opened: nothing to press yet
        expect(mainLabel()).toBe('Opening Peach Gummy…');
        expect(mainEl().disabled).toBe(true);
        await tick(400);
        expect(shortcuts.clickInstantActionButton).toHaveBeenCalledWith('Buy', 3000, expect.any(Function));
        // Opened by the shortcut but the modal is not in the DOM yet: still no Buy
        expect(mainLabel()).toBe('Opening Peach Gummy…');

        openModal();
        await tick(200);
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        // Armed only after a moment: an impatient second Next press must not buy
        expect(mainEl().disabled).toBe(true);
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        await tick(520);
        expect(mainEl().disabled).toBe(false);
        expect(gameClicks).toBe(0);

        mainEl().click();
        // Pressed after the click handler returned, once
        expect(gameClicks).toBe(0);
        await tick();
        expect(gameClicks).toBe(1);
        expect(mainEl().disabled).toBe(true);
        expect(mainLabel()).toBe('Sent…');

        // The answer and the closed form advance the walk
        answer(buyRow());
        document.querySelector('.Modal_modalContainer__abc').remove();
        await tick(200);
        expect(consumablesPanel._buyStep).toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(mainEl().disabled).toBe(false);
        expect(gameClicks).toBe(1);
    });

    test('a patient order words itself as posting an order and opens New Buy Listing', async () => {
        await startWalk({
            queue: [shortfall[1], shortfall[0]],
            modal: { item: 'star_fruit_gummy', qty: 3, header: 'Buy Listing', label: 'Post Buy Order' },
        });
        expect(shortcuts.clickListingButton).toHaveBeenCalledWith(
            '+ New Buy Listing',
            'Button_buy',
            3000,
            expect.any(Function)
        );
        expect(mainLabel()).toBe('Post buy order Star Fruit Gummy ×3');
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
        expect(mainLabel()).toBe('Order sent…');
    });
});

describe('Buy never buys without the player, or the wrong thing', () => {
    test('a double press is one confirm', async () => {
        await startWalk();
        mainEl().click();
        mainEl().click();
        await tick();
        mainEl().click();
        await tick(200);
        expect(gameClicks).toBe(1);
    });

    test('the player pressing the game confirm first leaves nothing for ours to press', async () => {
        await startWalk();
        confirmButton().click();
        expect(gameClicks).toBe(1);
        expect(mainLabel()).toBe('Sent…');
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
    });

    test('a quantity the player edited is refused with the numbers, then pressed once corrected', async () => {
        await startWalk();
        const input = document.querySelector('.MarketplacePanel_quantityInputs__y input');
        input.value = '9';
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('the modal says 9, not the queued 5');
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        expect(mainEl().title).toContain('Can’t confirm: the modal says 9, not the queued 5');
        input.value = '5';
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
    });

    test('a form for another item is never pressed, and the walk says the form did not open', async () => {
        await startWalk({ modal: { item: 'star_fruit_gummy' } });
        expect(mainLabel()).toBe('Opening Peach Gummy…');
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        await tick(9000);
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('The buy form for Peach Gummy did not open.');
        expect(consumablesPanel._buyStep).toBe(null);
    });

    test('a sell form of the same item is not a buy form', async () => {
        await startWalk({ modal: { header: 'Sell Now', label: 'Post Sell Order' } });
        expect(mainLabel()).toBe('Opening Peach Gummy…');
        await tick(9000);
        expect(gameClicks).toBe(0);
    });

    test('an enhanced form is not this step', async () => {
        await startWalk({ modal: { enhancement: 3 } });
        expect(mainLabel()).toBe('Opening Peach Gummy…');
        expect(gameClicks).toBe(0);
    });

    test('a disabled game confirm is not pressed and the reason is given', async () => {
        await startWalk({ modal: { disabled: true } });
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('the game’s confirm is disabled');
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
    });

    test('a form with no confirm button found is not pressed', async () => {
        await startWalk({ modal: { label: 'Zzz' } });
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('confirm button was not found');
    });

    test('a refusal from the server ends the Buy state, never re-arms it, and says to check', async () => {
        await startWalk();
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
        for (const handler of notices.handlers) handler({ level: 'error', key: 'errorNotification.orderNotFulfilled' });
        expect(toasts()).toContain('Check My Listings and your inventory');
        expect(consumablesPanel._buyStep).toBe(null);
        // Nothing of it was seen arriving, so it is offered again
        expect(mainLabel()).toBe('▶ Next: Peach Gummy (2 left)');
        await tick(1000);
        expect(gameClicks).toBe(1);
    });

    test.each(['price', 'quantity'])(
        'Enter in the %s box marks nothing sent; the game button still does',
        async (box) => {
            await startWalk();
            const quantity = document.querySelector('.MarketplacePanel_quantityInputs__y input');
            const row = document.createElement('div');
            row.className = 'MarketplacePanel_priceInputs__y';
            row.innerHTML = '<input value="100">';
            quantity.parentElement.parentElement.appendChild(row);
            quantity.value = '2';
            const input = box === 'price' ? row.querySelector('input') : quantity;
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            expect(consumablesPanel._buyStep.pressed).toBeFalsy();
            confirmButton().click();
            expect(consumablesPanel._buyStep.pressed).toBe(true);
            expect(consumablesPanel._buyStep.watch.count).toBe(2);
        }
    );

    test('the setting turned off after the step began refuses the press', async () => {
        await startWalk();
        settings.values.market_consumableBuyOpenRecommended = false;
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('setting is off');
    });

    test('a cancelled walk, its failed open does not toast', async () => {
        shortcuts.clickInstantActionButton = vi.fn(() => Promise.reject(new Error('Timeout waiting')));
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        document.querySelector('.toolasha-lab-buy-next-close').click();
        await tick(500);
        expect(toasts()).not.toContain('Could not open');
    });

    test('startBuyWalk takes an outside list into the same walk, and refuses an empty or zero one', () => {
        expect(consumablesPanel.startBuyWalk([])).toBe(false);
        expect(consumablesPanel.startBuyWalk([{ itemHrid: shortfall[0].itemHrid, count: 0 }])).toBe(false);
        expect(consumablesPanel._buyQueue || []).toEqual([]);
        expect(consumablesPanel.startBuyWalk([{ itemHrid: shortfall[0].itemHrid, count: 2.2 }])).toBe(true);
        expect(consumablesPanel._buyStep || consumablesPanel._buyQueue?.length).toBeTruthy();
    });

    describe('dropping the walk another feature started', () => {
        const queued = () => (consumablesPanel._buyQueue || []).map((item) => item.itemHrid);
        const startOwned = async () => {
            expect(consumablesPanel.startBuyWalk(shortfall, { owner: 'someone' })).toBe(true);
            await tick(400);
            openModal();
            await tick(800);
            expect(consumablesPanel._buyStep.phase).toBe('ready');
        };

        test('takes back its queue and the form that is up', async () => {
            await startOwned();
            expect(consumablesPanel.dropBuyWalk('someone else')).toBe(false);
            expect(consumablesPanel.dropBuyWalk('someone')).toBe(true);
            expect(consumablesPanel._buyStep).toBeNull();
            expect(queued()).toEqual([]);
            expect(closeClicks).toBe(1);
            expect(gameClicks).toBe(0);
            expect(document.getElementById('toolasha-lab-buy-next')).toBeNull();
            expect(consumablesPanel.dropBuyWalk('someone')).toBe(false);
        });

        test('leaves what the owner still wants, and a list the player started', async () => {
            await startOwned();
            expect(consumablesPanel.dropBuyWalk('someone', [STAR])).toBe(true);
            expect(consumablesPanel._buyStep).toBeNull();
            expect(queued()).toEqual([STAR]);
            consumablesPanel._startBuyAll([shortfall[1], shortfall[0]]);
            expect(consumablesPanel.dropBuyWalk('someone')).toBe(false);
            expect(consumablesPanel.dropBuyWalk(undefined)).toBe(false);
            expect(consumablesPanel._buyStep.itemHrid).toBe(shortfall[1].itemHrid);
            expect(queued()).toEqual([shortfall[0].itemHrid]);
        });

        test('a purchase already sent is waited for, and not offered again without an answer', async () => {
            await startOwned();
            consumablesPanel._onBuyConfirmClick();
            await tick();
            closeForm();
            await tick(200);
            expect(consumablesPanel.dropBuyWalk('someone')).toBe(true);
            expect(consumablesPanel._buyStep.phase).toBe('waiting');
            await tick(8200);
            expect(consumablesPanel._buyStep).toBeNull();
            expect(queued()).toEqual([]);
            expect(toasts()).toContain('no answer yet');
        });
    });

    test('the live New Buy Listing modal: exactly its Post Buy Listing confirm is pressed, once', async () => {
        consumablesPanel._startBuyAll([shortfall[1], shortfall[0]]);
        await tick(400);
        const modal = document.createElement('div');
        modal.className = 'Modal_modalContainer__live';
        modal.innerHTML =
            '<div class="MarketplacePanel_header__x">Buy Listing</div>' +
            '<div><svg><use href="/static/media/items.svg#star_fruit_gummy"></use></svg></div>' +
            '<div class="MarketplacePanel_label__a">Tradable range: 98 – 122</div>' +
            '<div class="MarketplacePanel_priceDisplay__b">110</div>' +
            '<div class="MarketplacePanel_quantityInputs__y"><div>Quantity (You Can Afford: 116B</div><input value="3">' +
            ['÷2', 'Min', '-', '+', 'Max', '×2']
                .map((t) => '<button class="Button_button__1 Button_fullWidth__2 Button_small__3">' + t + '</button>')
                .join('') +
            ['10', '100', '1,000'].map((t) => '<button class="mwi-quick-input-btn">' + t + '</button>').join('') +
            '</div>' +
            '<button class="Button_button__1 Button_success__4">Post Buy Listing</button>' +
            '<button class="Modal_closeButton__z">x</button>';
        const presses = [];
        for (const btn of modal.querySelectorAll('button')) {
            if (btn.textContent === 'Post Buy Listing') wireConfirm(btn, (text) => presses.push(text));
            else btn.addEventListener('click', () => presses.push(btn.textContent));
        }
        document.body.appendChild(modal);
        await tick(800);
        expect(mainLabel()).toBe('Post buy order Star Fruit Gummy ×3');
        mainEl().click();
        mainEl().click();
        await tick();
        expect(presses).toEqual(['Post Buy Listing']);
    });

    test('a press the price check holds presses nothing and can be pressed again', async () => {
        consumablesPanel._startBuyAll([shortfall[1], shortfall[0]]);
        await tick(400);
        openModal({ item: 'star_fruit_gummy', qty: 3 });
        await tick(800);
        const hold = (event) => event.preventDefault();
        window.addEventListener('toolasha:before-walk-post', hold, true);
        consumablesPanel._onBuyConfirmClick();
        await tick();
        expect(reactPresses).toBe(0);
        expect(consumablesPanel._buyStep.phase).toBe('ready');

        window.removeEventListener('toolasha:before-walk-post', hold, true);
        consumablesPanel._onBuyConfirmClick();
        await tick();
        expect(reactPresses).toBe(1);
    });

    test('Iron Cow characters get the old walk, with no Buy', async () => {
        game.mode = '/game_modes/ironcow';
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        await tick(400);
        openModal();
        await tick(400);
        expect(consumablesPanel._buyStep).toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(gameClicks).toBe(0);
    });

    test('with the recommended form switched off the walk offers Next, never Buy', async () => {
        settings.values.market_consumableBuyOpenRecommended = false;
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        await tick(400);
        openModal();
        await tick(400);
        expect(shortcuts.clickInstantActionButton).not.toHaveBeenCalled();
        expect(consumablesPanel._buyStep).toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });
});

describe('every other way a step ends', () => {
    test('closing the form without buying counts the item as done and says so', async () => {
        await startWalk();
        document.querySelector('.Modal_modalContainer__abc').remove();
        await tick(200);
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('Peach Gummy was closed without buying.');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('an empty book with no Buy Now falls back to a buy listing form', async () => {
        shortcuts.clickInstantActionButton = vi.fn(() => Promise.reject(new Error('Timeout waiting')));
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        await tick(400);
        expect(shortcuts.clickListingButton).toHaveBeenCalledWith(
            '+ New Buy Listing',
            'Button_buy',
            3000,
            expect.any(Function)
        );
        expect(toasts()).not.toContain('Could not open');
        expect(gameClicks).toBe(0);
    });

    test('a form that never opens leaves Next, not a Buy with nothing behind it', async () => {
        shortcuts.clickInstantActionButton = vi.fn(() => Promise.reject(new Error('Timeout waiting')));
        shortcuts.clickListingButton = vi.fn(() => Promise.reject(new Error('Timeout waiting')));
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        await tick(400);
        expect(toasts()).toContain('Could not open Buy Now or a buy listing for Peach Gummy');
        expect(consumablesPanel._buyStep).toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(mainEl().disabled).toBe(false);
    });

    test('Skip closes the form and goes back to Next without pressing anything', async () => {
        await startWalk();
        document.querySelector('.toolasha-lab-buy-next-skip').click();
        expect(closeClicks).toBe(1);
        expect(gameClicks).toBe(0);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('after Buy is sent, Skip still moves on (a press that never landed cannot strand the walk)', async () => {
        await startWalk();
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
        expect(consumablesPanel._buyStep?.phase).toBe('sent');
        const skip = document.querySelector('.toolasha-lab-buy-next-skip');
        expect(skip.style.display).toBe('');
        skip.click();
        expect(consumablesPanel._buyStep).toBe(null);
        expect(closeClicks).toBe(0);
        expect(gameClicks).toBe(1);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(consumablesPanel._buyNote).toContain('check My Listings');
    });

    test('a search still polling for its button stops once the step is skipped', async () => {
        let cancelled = null;
        shortcuts.clickInstantActionButton = vi.fn((_text, _timeout, isCancelled) => {
            cancelled = isCancelled;
            return new Promise(() => {});
        });
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        await tick(400);
        expect(cancelled()).toBe(false);
        document.querySelector('.toolasha-lab-buy-next-close').click();
        expect(cancelled()).toBe(true);
    });

    test('a search still polling for its button stops when the character changes', async () => {
        let cancelled = null;
        shortcuts.clickInstantActionButton = vi.fn((_text, _timeout, isCancelled) => {
            cancelled = isCancelled;
            return new Promise(() => {});
        });
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        await tick(400);
        expect(cancelled()).toBe(false);
        bus.characterId = 'char2';
        expect(cancelled()).toBe(true);
    });

    test('cancelling mid-step stops the walk and nothing is pressed afterwards', async () => {
        await startWalk();
        document.querySelector('.toolasha-lab-buy-next-close').click();
        expect(widget()).toBe(null);
        expect(consumablesPanel._buyStep).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual([]);
        await tick(1000);
        expect(gameClicks).toBe(0);
    });

    test('a cancel before the form has opened never opens it', async () => {
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        inlineBtn().click();
        document.querySelector('.toolasha-lab-buy-next-close').click();
        await tick(400);
        expect(shortcuts.clickInstantActionButton).not.toHaveBeenCalled();
    });

    test('the panel shown mid-step carries the same Buy inline, and hiding it brings the widget back', async () => {
        await startWalk();
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        consumablesPanel.show();
        await tick();
        expect(widget()).toBe(null);
        expect(inlineBtn().textContent).toBe('Buy Peach Gummy ×5');
        expect(document.querySelector('.toolasha-consumables-inline-skip')).not.toBe(null);
        inlineBtn().click();
        await tick();
        expect(gameClicks).toBe(1);
        expect(inlineBtn().disabled).toBe(true);
        consumablesPanel.hide({ remember: false });
        expect(mainLabel()).toBe('Sent…');
        answer(buyRow());
        document.querySelector('.Modal_modalContainer__abc').remove();
        await tick(200);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('the last item: its form closing ends the walk and removes the control', async () => {
        consumablesPanel._startBuyAll([shortfall[0]]);
        await tick(400);
        openModal();
        await tick(200);
        await tick(600);
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
        answer(buyRow());
        document.querySelector('.Modal_modalContainer__abc').remove();
        await tick(200);
        expect(widget()).toBe(null);
        expect(consumablesPanel._buyStep).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual([]);
    });

    test('a character switch mid-walk drops the walk and presses nothing', async () => {
        await startWalk();
        bus.characterId = 'char2';
        dataManager.emit('character_switched');
        await tick();
        expect(consumablesPanel._buyStep).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual([]);
        expect(widget()).toBe(null);
        await tick(1000);
        expect(gameClicks).toBe(0);
    });

    test('a different character with no switch event yet is still not pressed for', async () => {
        await startWalk();
        bus.characterId = 'char2';
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        expect(consumablesPanel._buyStep).toBe(null);
    });
});

/** Press the walk's Buy and let the game close the form, as it does whether or not it takes the order */
const pressAndClose = async () => {
    mainEl().click();
    await tick();
    closeForm();
    await tick(200);
};
/** Open the form for the queue's next item and wait out the arm delay */
const openNext = async (modal = {}) => {
    mainEl().click();
    await tick(400);
    openModal(modal);
    await tick(200);
    await tick(600);
};

describe('the press reaches the game', () => {
    test('a redraw taking over 100 ms cannot delay the press or turn it into a scripted click', async () => {
        await startWalk();
        const redraw = consumablesPanel._refreshBuyUi.bind(consumablesPanel);
        const spy = vi.spyOn(consumablesPanel, '_refreshBuyUi').mockImplementation(() => {
            vi.setSystemTime(Date.now() + 150);
            redraw();
        });
        mainEl().click();
        await tick();
        expect(reactPresses).toBe(1);
        expect(domClicks).toBe(0);
        spy.mockRestore();
    });

    test('a page too busy to press in time hands the step back, and the next press buys', async () => {
        await startWalk();
        mainEl().click();
        vi.setSystemTime(Date.now() + 150);
        await tick();
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('too busy to send it in time');
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
    });

    test('a confirm with no handler of its own is left to the player', async () => {
        await startWalk();
        document.getElementById('root')._reactRootContainer.current.child = null;
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(0);
        expect(toasts()).toContain('press it yourself');
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
    });
});

describe('nothing counts as bought until the game shows it', () => {
    test('a closed form with no answer is said aloud and the item offered again', async () => {
        await startWalk();
        await pressAndClose();
        expect(mainLabel()).toBe('Waiting for the game…');
        expect(mainEl().disabled).toBe(true);
        await tick(8200);
        expect(toasts()).toContain('Peach Gummy: no answer yet. Check My Listings before buying again.');
        expect(mainLabel()).toBe('▶ Next: Peach Gummy (2 left)');
    });

    test('an answer after the form closed finishes the step', async () => {
        await startWalk();
        await pressAndClose();
        await tick(3000);
        answer(buyRow());
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(toasts()).not.toContain('no answer yet');
        expect(consumablesPanel._buyProofHandlers).toBe(null);
    });

    test('a late answer takes the offered-again item back out', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        answer(buyRow());
        expect(toasts()).toContain('Peach Gummy was bought after all.');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('a late answer with the second form already open closes it unpressed', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        await openNext();
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        answer(buyRow());
        expect(closeClicks).toBe(1);
        expect(consumablesPanel._buyStep).toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        await tick(1000);
        expect(gameClicks).toBe(1);
    });

    test('a listing that turned up without a message is found before the item is reopened', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        game.listings = [buyRow()];
        mainEl().click();
        await tick(400);
        expect(consumablesPanel._buyStep).toBe(null);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(shortcuts.clickInstantActionButton).toHaveBeenCalledTimes(1);
    });

    test('the second press of an unanswered item buys it, once', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        await openNext();
        await pressAndClose();
        answer(buyRow());
        expect(gameClicks).toBe(2);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('one answer never proves two identical items', async () => {
        await startWalk({ queue: [shortfall[0], shortfall[0]] });
        await pressAndClose();
        const row = buyRow();
        answer(row);
        await openNext();
        await pressAndClose();
        dataManager.emit('market_listings_updated', buildListingsUpdated([row]));
        await tick(8200);
        expect(toasts()).toContain('Peach Gummy: no answer yet');
        expect(mainLabel()).toBe('▶ Next: Peach Gummy (1 left)');
    });

    test('the bag alone shows an instant buy once no row has come, even after one was used', async () => {
        holds(PEACH, 10);
        await startWalk();
        mainEl().click();
        await tick();
        holds(PEACH, 9);
        closeForm();
        await tick(200);
        holds(PEACH, 14);
        expect(mainLabel()).toBe('Waiting for the game…');
        await tick(8200);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(toasts()).not.toContain('no answer yet');
    });

    test('a smaller rise (loot, cooking) does not count a dropped instant buy as bought', async () => {
        await startWalk();
        await pressAndClose();
        holds(PEACH, 2);
        await tick(8200);
        expect(toasts()).toContain('Peach Gummy: no answer yet');
    });

    test('a rise long after the press no longer withdraws the second offer', async () => {
        await startWalk();
        await pressAndClose();
        await tick(70000);
        holds(PEACH, 50);
        expect(mainLabel()).toBe('▶ Next: Peach Gummy (2 left)');
    });

    test('a partial fill is reported in the measured order: bag first, then the filled row', async () => {
        await startWalk();
        await pressAndClose();
        holds(PEACH, 2);
        answer(buyRow(PEACH, 5, { filledQuantity: 2 }));
        expect(toasts()).toContain('Only 2 of 5 Peach Gummy were bought.');
    });

    test('an amount the player edited is the amount watched', async () => {
        await startWalk();
        const input = document.querySelector('.MarketplacePanel_quantityInputs__y input');
        input.value = '2';
        confirmButton().click();
        expect(consumablesPanel._buyStep.watch.count).toBe(2);
        holds(PEACH, 2);
        expect(consumablesPanel._buyStep.watch.rose).toBe(true);
        document.querySelector('[class*="Modal_modal"]')?.remove();
        await tick(400);
        answer(buyRow(PEACH, 2, { filledQuantity: 2, status: '/market_listing_status/filled' }));
        expect(toasts()).not.toContain('were bought');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('a partial fill answered late says how much', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        answer(buyRow(PEACH, 5, { filledQuantity: 2 }));
        expect(toasts()).toContain('Only 2 of 5 Peach Gummy were bought.');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('an instant buy whose connection dropped is not offered again', async () => {
        holds(PEACH, 10);
        await startWalk();
        await pressAndClose();
        // Reconnected with some eaten and the filled row gone
        game.droppedAt = Date.now();
        holds(PEACH, 8);
        await tick(8200);
        expect(toasts()).toContain('Could not tell whether Peach Gummy was bought');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test('a connection that drops after the item was offered again withdraws the offer', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        game.droppedAt = Date.now();
        mainEl().click();
        await tick(400);
        expect(toasts()).toContain('Could not tell whether Peach Gummy was bought');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(shortcuts.clickInstantActionButton).toHaveBeenCalledTimes(1);
    });

    test('a buy order is still offered again after a reconnect, its listing would be there', async () => {
        await startWalk({
            queue: [shortfall[1], shortfall[0]],
            modal: { item: 'star_fruit_gummy', qty: 3, header: 'Buy Listing', label: 'Post Buy Listing' },
        });
        await pressAndClose();
        game.droppedAt = Date.now();
        await tick(8200);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (2 left)');
    });

    test('a new walk started while waiting does not list the unanswered item twice', async () => {
        await startWalk();
        await pressAndClose();
        consumablesPanel.startBuyWalk(shortfall);
        await tick(8200);
        expect(consumablesPanel._buyQueue.map((item) => item.itemHrid)).toEqual([PEACH, STAR]);
    });

    test('a new walk started while waiting drops its copy once the purchase shows', async () => {
        await startWalk();
        await pressAndClose();
        consumablesPanel.startBuyWalk(shortfall);
        answer(buyRow());
        expect(consumablesPanel._buyQueue.map((item) => item.itemHrid)).toEqual([STAR]);
    });

    test('a new walk keeps watching an item already offered again', async () => {
        await startWalk();
        await pressAndClose();
        await tick(8200);
        consumablesPanel._startBuyAll([shortfall[1]]);
        expect(consumablesPanel._buyStep.itemHrid).toBe(PEACH);
        answer(buyRow());
        expect(consumablesPanel._buyQueue.map((item) => item.itemHrid)).toEqual([STAR]);
        expect(consumablesPanel._buyStep).toBe(null);
    });

    test('a buy order is not shown by the item arriving, only by its listing', async () => {
        await startWalk({
            queue: [shortfall[1], shortfall[0]],
            modal: { item: 'star_fruit_gummy', qty: 3, header: 'Buy Listing', label: 'Post Buy Listing' },
        });
        await pressAndClose();
        holds(STAR, 50);
        expect(mainLabel()).toBe('Waiting for the game…');
        answer(buildRestingBuy({ id: ++listingId, itemHrid: STAR, orderQuantity: 3 }));
        expect(mainLabel()).toBe('▶ Next: Peach Gummy (1 left)');
    });

    test('an older order for the item filling is not proof of this one', async () => {
        const old = buyRow(PEACH, 5, { status: '/market_listing_status/active', filledQuantity: 0 });
        game.listings = [old];
        await startWalk();
        await pressAndClose();
        dataManager.emit('market_listings_updated', buildListingsUpdated([{ ...old, filledQuantity: 5 }]));
        await tick(8200);
        expect(toasts()).toContain('Peach Gummy: no answer yet');
    });

    test('a partly filled instant buy is bought, and says how much', async () => {
        await startWalk();
        await pressAndClose();
        answer(buyRow(PEACH, 5, { filledQuantity: 2 }));
        expect(toasts()).toContain('Only 2 of 5 Peach Gummy were bought.');
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
    });

    test("the player's own press of the game button is watched the same way", async () => {
        await startWalk();
        confirmButton().click();
        closeForm();
        await tick(200);
        expect(mainLabel()).toBe('Waiting for the game…');
        answer(buyRow());
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(reactPresses).toBe(0);
    });

    test('time spent disconnected does not count against the answer', async () => {
        await startWalk();
        await pressAndClose();
        game.connected = false;
        await tick(20000);
        expect(mainLabel()).toBe('Waiting for the game…');
        game.connected = true;
        game.listings = [buyRow()];
        await tick(200);
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        expect(toasts()).not.toContain('no answer yet');
    });

    test('a character switch while waiting drops the walk and its listeners', async () => {
        const listening = () => ['market_listings_updated', 'items_updated'].map((e) => bus.handlers[e]?.length || 0);
        const before = listening();
        await startWalk();
        await pressAndClose();
        expect(listening()).toEqual(before.map((n) => n + 1));
        bus.characterId = 'char2';
        dataManager.emit('character_switched');
        expect(consumablesPanel._buyStep).toBe(null);
        expect(consumablesPanel._buyQueue).toEqual([]);
        expect(listening()).toEqual(before);
        await tick(9000);
        expect(toasts()).not.toContain('no answer yet');
    });

    test('Skip while waiting moves on without offering the item again', async () => {
        await startWalk();
        await pressAndClose();
        document.querySelector('.toolasha-lab-buy-next-skip').click();
        expect(mainLabel()).toBe('▶ Next: Star Fruit Gummy (1 left)');
        await tick(9000);
        expect(toasts()).not.toContain('no answer yet');
    });

    test('another modal in front of the buy form does not read as the form closing', async () => {
        await startWalk();
        const other = document.createElement('div');
        other.className = 'Modal_modalContainer__other';
        other.textContent = 'Welcome back';
        document.body.prepend(other);
        await tick(400);
        expect(mainLabel()).toBe('Buy Peach Gummy ×5');
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
    });
});

/** A held Enter clicks again on every repeat unless the keydown is prevented. @returns {boolean} */
const heldEnterStopped = (el) =>
    !el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));

describe('the walk button takes one press per press', () => {
    test('a held Enter buys nothing', async () => {
        consumablesPanel.show();
        await tick();
        consumablesPanel._registerBuyQueue('Combat', shortfall);
        consumablesPanel.bodyEl.appendChild(consumablesPanel._renderInlineBuyWalk());
        expect(heldEnterStopped(inlineBtn())).toBe(true);
        inlineBtn().click();
        await tick(400);
        openModal();
        await tick(800);
        expect(mainEl().disabled).toBe(false);
        expect(heldEnterStopped(mainEl())).toBe(true);
        mainEl().click();
        await tick();
        expect(gameClicks).toBe(1);
    });
});
