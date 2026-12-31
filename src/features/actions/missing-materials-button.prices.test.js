/** @vitest-environment happy-dom
 *
 * A bill line with a price, a maximum and an order type, and the units already on order. Opened through
 * `openMaterialsList`, tabs pressed for real, forms filled by the real autofill. The worst outcome is a form
 * filled with more units than are needed or above the limit, so every refusal asserts both boxes are untouched.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    inventory: [],
    items: {},
    listings: [],
    prices: {},
    settings: {},
    characterId: 'char1',
    gameMode: 'standard',
    // What the marketplace page shows
    page: null,
    armed: null,
    opened: [],
    toasts: [],
    confirms: 0,
    onMessage: null,
    modalWatchers: {},
    // The order book the game last sent, and the data manager's listeners
    books: null,
    listeners: [],
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
    getItemPrices: (hrid, level = 0) => state.prices[`${hrid}@${level}`] || null,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getMarketListings: () => state.listings,
        getInitClientData: () => ({ itemDetailMap: state.items, actionDetailMap: {} }),
        getActionDetails: () => null,
        getItemDetails: (hrid) => state.items[hrid] || null,
        getCurrentActions: () => [],
        getCurrentCharacterId: () => state.characterId,
        getCurrentCharacterGameMode: () => state.gameMode,
        getLastOrderBooks: () => state.books,
        getLastOrderBooksAt: () => (state.books ? Date.now() : 0),
        on: (event, handler) => state.listeners.push({ event, handler }),
        off: (event, handler) => {
            state.listeners = state.listeners.filter((l) => !(l.event === event && l.handler === handler));
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? key === 'actions_missingMaterialsButton_countOrders',
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, className, handler) => {
            state.modalWatchers[id] = handler;
            return () => delete state.modalWatchers[id];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        onSocketEvent: () => {},
        on: (type, handler) => {
            state.onMessage = handler;
        },
        off: () => {},
    },
}));
// The real autofill manager, watched: what it was last armed with is what the tests read
vi.mock('../../utils/marketplace-autofill.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        createAutofillManager: (id) => {
            const manager = real.createAutofillManager(id);
            return {
                ...manager,
                setPendingCalculation: (fn, options) => {
                    state.armed = { fn, ...options };
                    manager.setPendingCalculation(fn, options);
                },
                clearQuantity: () => {
                    state.armed = null;
                    manager.clearQuantity();
                },
                clearPending: (fn) => {
                    if (state.armed?.fn === fn) state.armed = null;
                    manager.clearPending(fn);
                },
            };
        },
    };
});
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: () => null,
    attachInputListeners: () => {},
    performInitialUpdate: () => {},
    onActionPanelsRefresh: () => () => {},
    onDetailPanel: () => () => {},
    resolveDetailPanel: () => ({ panel: null, actionHrid: null }),
}));
vi.mock('../../utils/material-calculator.js', async (importOriginal) => ({
    // The real merge: one line per item and level is what the control walks
    mergeMaterialsByItem: (await importOriginal()).mergeMaterialsByItem,
    calculateMaterialRequirements: () => [],
    calculateEnhancementMaterialRequirements: () => [],
    calculateEnhancementWholeAttempts: () => 1,
    calculateQueuedMaterialsForAction: () => new Map(),
    unclaimedBoughtCount: () => 0,
}));
vi.mock('./enhancement-display.js', () => ({
    getProtectionItemFromUI: () => null,
    getProtectFromLevelFromUI: () => 0,
    getCurrentEnhancementLevel: () => 0,
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: () => null }));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: () => null,
    getActionHridFromFiber: () => null,
}));
vi.mock('../../utils/toast.js', () => ({ showToast: (message) => state.toasts.push(message) }));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
    testerShopCoinCost: () => 0,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    INVENTORY_LOCATION: '/item_locations/inventory',
    reservedElsewhere: () => 0,
    effectiveInventory: (itemHrid, level, { held } = {}) => held,
    shortfallNote: () => '',
    reserve: async () => true,
    release: async () => true,
}));

const { default: missingMaterials, openMaterialsList } = await import('./missing-materials-button.js');
const { default: autoFillPrice } = await import('../market/auto-fill-price.js');
const { nextPriceUp } = await import('../../utils/market-values.js');

const CHEESE = '/items/cheese';
const LUMBER = '/items/lumber';
const SHIELD = '/items/manticore_shield';

let container;

function nativeTab(label) {
    const tab = document.createElement('button');
    tab.setAttribute('role', 'tab');
    tab.textContent = label;
    const badge = document.createElement('span');
    badge.className = 'TabsComponent_badge';
    tab.appendChild(badge);
    return tab;
}

function buildDom() {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-mwi-walk-buying');
    const nav = document.createElement('div');
    nav.className = 'NavigationBar_nav__3uuUl';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-label', 'navigationBar.marketplace');
    nav.appendChild(svg);
    container = document.createElement('div');
    container.className = 'MuiTabs-flexContainer';
    container.setAttribute('role', 'tablist');
    container.append(nativeTab('My Listings'), nativeTab('Market Listings'));
    Object.defineProperty(container, 'offsetParent', { get: () => document.body, configurable: true });
    Object.defineProperty(container, 'getBoundingClientRect', { value: () => ({ width: 100 }), configurable: true });
    const root = document.createElement('div');
    root.id = 'root';
    root._reactRootContainer = {
        current: {
            stateNode: {
                handleGoToMarketplace: (itemHrid, enhancementLevel) => {
                    state.page = { itemHrid, enhancementLevel };
                },
            },
            child: null,
            sibling: null,
        },
    };
    document.body.append(nav, container, root);
}

/**
 * A buy form as the game draws it, handed to every modal watcher. Its confirm button and Best Price label count
 * their presses.
 */
function openForm(kind, { itemHrid = state.page.itemHrid, asleep = false, level = state.page?.enhancementLevel } = {}) {
    const modal = document.createElement('div');
    modal.className = 'Modal_modalContainer__x';
    const slug = itemHrid.split('/').pop();
    modal.innerHTML = `
        <div class="MarketplacePanel_header__x">${kind === 'instant' ? 'Buy Now' : 'Buy Listing'}</div>
        <div class="Item_itemContainer__x"><svg><use href="items_sprite.svg#${slug}"></use></svg></div>
        <div>Best Buy Price: <span class="MarketplacePanel_bestPrice__x">500</span></div>
        ${level > 0 ? `<div><div>Enhancement Level</div><input type="text" value="${level}"></div>` : ''}
        <div class="MarketplacePanel_inputContainer__x">
            <div class="MarketplacePanel_priceInputs__x">${
                asleep ? '<div class="MarketplacePanel_priceDisplay__x">500</div>' : '<input type="text" value="500">'
            }</div>
        </div>
        <div>Quantity</div>
        <div class="MarketplacePanel_quantityInputs__x"><input type="text" value="1"></div>
        <button class="Button_success__x">${kind === 'instant' ? 'Buy' : 'Post Buy Listing'}</button>`;
    const display = modal.querySelector('[class*="priceDisplay"]');
    display?.addEventListener('click', () => {
        display.outerHTML = '<input type="text" value="500">';
    });
    modal.querySelector('button').addEventListener('click', () => state.confirms++);
    modal.querySelector('[class*="bestPrice"]').addEventListener('click', () => state.bestPriceClicks++);
    modal.getClientRects = () => [{}];
    document.body.appendChild(modal);
    state.opened.push({ kind, ...state.page });
    fireWatchers(modal);
    return modal;
}

const fireWatchers = (modal) => Object.values(state.modalWatchers).forEach((handler) => handler(modal));
const form = () => document.querySelector('[class*="Modal_modalContainer"]');
const closeForm = () => form()?.remove();
const priceBox = () => form().querySelector('[class*="priceInputs"] input');
const amountBox = () => form().querySelector('[class*="quantityInputs"] input');
/** [price, amount] as the form holds them */
const filled = () => [priceBox().value, amountBox().value];
const UNTOUCHED = ['500', '1'];
const note = () => form().querySelector('.mwi-bill-line-note')?.textContent || '';

function fakeShortcuts() {
    const press = (kind, isCancelled, isReady) => {
        if (isCancelled?.()) return Promise.reject(new Error('Cancelled'));
        if (isReady && !isReady()) return Promise.reject(new Error('Timeout'));
        openForm(kind);
        return Promise.resolve();
    };
    return {
        currentMarketItem: () => state.page,
        clickInstantActionButton: (text, timeout, isCancelled, isReady) => press('instant', isCancelled, isReady),
        clickListingButton: (text, cls, timeout, isCancelled, isReady) => press('order', isCancelled, isReady),
    };
}

const tabFor = (itemHrid, level = 0) =>
    container.querySelector(`[data-item-hrid="${itemHrid}"][data-enhancement-level="${level}"]`);
const badge = (itemHrid, level = 0) =>
    tabFor(itemHrid, level).querySelector('[class*="TabsComponent_badge"] > div > div:nth-child(2)').textContent.trim();
const armedQuantity = () => state.armed?.fn();

async function open(lines) {
    const opening = openMaterialsList(lines);
    await vi.advanceTimersByTimeAsync(500);
    await opening;
}

/** Press a real tab and let the form open and fill */
async function press(itemHrid = CHEESE, level = 0) {
    tabFor(itemHrid, level).click();
    await vi.advanceTimersByTimeAsync(1500);
}

const order = (quantity, extra = {}) => ({
    id: `order-${quantity}`,
    isSell: false,
    itemHrid: CHEESE,
    enhancementLevel: 0,
    price: 990,
    orderQuantity: quantity,
    filledQuantity: 0,
    unclaimedItemCount: 0,
    status: '/market_listing_status/active',
    ...extra,
});

/** The listings change the way the game reports it */
function listings(rows) {
    state.listings = rows;
    for (const { event, handler } of [...state.listeners]) if (event === 'market_listings_updated') handler({});
}

/** The order book of an item, as the game sends it when its page opens */
function book({ bids = [], asks = [], itemHrid = CHEESE, level = 0 }) {
    const row = ([price, quantity = 100], index) => ({ listingId: `${price}-${index}`, price, quantity });
    state.books = {
        marketItemOrderBooks: { itemHrid, orderBooks: { [level]: { bids: bids.map(row), asks: asks.map(row) } } },
    };
}

const line = (extra = {}) => ({ itemHrid: CHEESE, count: 20, ...extra });
/** 1,000 and the game's next steps above it */
const UP = nextPriceUp(1000);
const UP2 = nextPriceUp(UP);

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(state, {
        inventory: [],
        listings: [],
        listeners: [],
        books: null,
        characterId: 'char1',
        gameMode: 'standard',
        page: null,
        armed: null,
        opened: [],
        toasts: [],
        confirms: 0,
        bestPriceClicks: 0,
        prices: {},
    });
    state.settings = { market_consumableBuyOpenRecommended: true };
    state.items = {
        [CHEESE]: { name: 'Cheese', isTradable: true },
        [LUMBER]: { name: 'Lumber', isTradable: true },
        [SHIELD]: { name: 'Manticore Shield', isTradable: true },
    };
    buildDom();
    window.Toolasha = { Market: { marketplaceShortcuts: fakeShortcuts() } };
});

afterEach(() => {
    autoFillPrice.disable();
    document.querySelector('[data-mwi-clear-all-tab]')?.click();
    vi.useRealTimers();
    delete window.Toolasha;
});

describe('units already on order', () => {
    test('an order placed after the bill opened shows on the tab and is not filled in again', async () => {
        await open([line()]);
        expect(badge(CHEESE)).toBe('Missing: 20');

        listings([order(20)]);
        expect(badge(CHEESE)).toBe('On order: 20');
        expect(tabFor(CHEESE).getAttribute('data-on-order')).toBe('20');
        expect(tabFor(CHEESE).getAttribute('data-missing-quantity')).toBe('20');

        await press();
        expect(armedQuantity()).toBe(0);
        expect(state.opened).toEqual([]);
    });

    test('partly on order, two orders adding up, and a cancelled one bringing the shortfall back', async () => {
        await open([line()]);
        listings([order(10), order(5)]);
        expect(badge(CHEESE)).toBe('Missing: 5 · 15 on order');
        await press();
        expect(armedQuantity()).toBe(5);

        listings([order(5)]);
        expect(badge(CHEESE)).toBe('Missing: 15 · 5 on order');
        listings([]);
        expect(badge(CHEESE)).toBe('Missing: 20');
        expect(tabFor(CHEESE).hasAttribute('data-on-order')).toBe(false);
        expect(armedQuantity()).toBe(20);
    });

    test('a partly filled order is counted once: the filled part as held, the rest as on order', async () => {
        await open([line()]);
        listings([order(15, { filledQuantity: 10, unclaimedItemCount: 10 })]);
        expect(tabFor(CHEESE).getAttribute('data-missing-quantity')).toBe('20');
        // The unclaimed count is mocked away here, so only the open remainder is netted
        expect(badge(CHEESE)).toBe('Missing: 15 · 5 on order');
    });

    test('an order the line already counted is not netted twice', async () => {
        state.listings = [order(15)];
        await open([line({ count: 5, onOrder: 15 })]);
        expect(badge(CHEESE)).toBe('Missing: 5');
        await press();
        expect(armedQuantity()).toBe(5);
    });

    test('an order at +0 covers nothing at +7, and the other way round', async () => {
        await open([line({ itemHrid: SHIELD, count: 3 }), line({ itemHrid: SHIELD, count: 2, enhancementLevel: 7 })]);
        listings([order(3, { itemHrid: SHIELD })]);
        expect([badge(SHIELD), badge(SHIELD, 7)]).toEqual(['On order: 3', 'Missing: 2']);
        listings([order(2, { itemHrid: SHIELD, enhancementLevel: 7 })]);
        expect([badge(SHIELD), badge(SHIELD, 7)]).toEqual(['Missing: 3', 'On order: 2']);
    });

    test('the amount is what is left when the form fills, not when the tab was pressed', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        tabFor(CHEESE).click();
        listings([order(12)]);
        await vi.advanceTimersByTimeAsync(1500);
        expect(filled()).toEqual(['1000', '8']);
    });
});

describe('open orders not counted', () => {
    const OFF = { actions_missingMaterialsButton_countOrders: false };
    const orderSwitch = (level = 0) => tabFor(CHEESE, level).querySelector('[data-mwi-order-switch]');

    test.each([
        ['an order placed after the bill opened', line(), [order(20)], 0, 'Missing: 20', 20],
        ['a bill netted by its caller', line({ count: 5, onOrder: 15 }), [order(15)], 0, 'Missing: 20', 20],
        [
            'an enhanced line, whose bought and uncollected unit still counts',
            line({ count: 3, enhancementLevel: 7 }),
            [order(2, { enhancementLevel: 7, filledQuantity: 1, unclaimedItemCount: 1 })],
            7,
            'Missing: 2 · 1 on order',
            2,
        ],
    ])('setting off: %s', async (_name, billLine, rows, level, text, quantity) => {
        state.settings = { ...state.settings, ...OFF };
        state.listings = rows;
        await open([billLine]);
        expect(badge(CHEESE, level)).toBe(text);
        expect(orderSwitch(level)).toBeNull();
        await press(CHEESE, level);
        expect(armedQuantity()).toBe(quantity);
    });

    test('a press on the words switches one line off and on, and does not open the item', async () => {
        state.listings = [order(15)];
        await open([line({ count: 5, onOrder: 15 })]);
        listings([order(15), order(3)]);
        expect(badge(CHEESE)).toBe('Missing: 2 · 3 on order');

        orderSwitch().click();
        await vi.advanceTimersByTimeAsync(1500);
        expect(badge(CHEESE)).toBe('Missing: 20 · not counted');
        expect(tabFor(CHEESE).hasAttribute('data-on-order')).toBe(false);
        expect(state.opened).toEqual([]);
        expect(armedQuantity()).toBeUndefined();

        // A redraw keeps it, and a press of the tab fills everything
        listings([order(15), order(3)]);
        await press();
        expect(armedQuantity()).toBe(20);

        closeForm();
        orderSwitch().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(badge(CHEESE)).toBe('Missing: 2 · 3 on order');
        expect(armedQuantity()).toBe(2);

        // A new bill starts with every line counted again
        orderSwitch().click();
        await open([line()]);
        expect(badge(CHEESE)).toBe('Missing: 2 · 18 on order');
    });
});

describe('the on order switch under a finger', () => {
    afterEach(() => vi.unstubAllGlobals());

    test('is a real 32 px box in a tab that may grow, with nothing reaching up into the name', async () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        state.listings = [order(15)];
        await open([line({ price: 1000 })]);
        const words = tabFor(CHEESE).querySelector('[data-mwi-order-switch]');
        const { style } = words;
        // A line of its own after the cost, with no dot left hanging before it
        expect(words.previousSibling.nodeName).toBe('BR');
        expect(words.previousSibling.previousSibling.textContent.trim()).toMatch(/^Missing: 5 · [\d.]+K?$/);
        expect(words.nextSibling?.textContent.trim() ?? '').toBe('');
        expect(style.minHeight).toBe('32px');
        expect(style.marginTop).toBe('');
        expect(style.paddingTop).toBe('0px');
        expect(tabFor(CHEESE).style.height).toBe('auto');
    });
});

describe('a priced buy listing', () => {
    test('opens the buy listing with price and amount, and presses nothing', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000, maxPrice: UP2, form: 'order' })]);
        expect(tabFor(CHEESE).title).toBe(`Buy listing · price 1,000 · maximum ${UP2.toLocaleString('en-US')}`);
        expect(badge(CHEESE)).toBe('Missing: 20 · 20.0K');
        await press();
        expect(state.opened).toEqual([{ kind: 'order', itemHrid: CHEESE, enhancementLevel: 0 }]);
        expect(filled()).toEqual(['1000', '20']);
        expect(note()).toBe('');
        expect(state.confirms).toBe(0);
    });

    test.each([
        ['a rival below', { price: 1000 }, [[900]], '1000', ''],
        ['a rival equal, no maximum', { price: 1000 }, [[1000]], '1000', 'not be first'],
        ['a rival above, no maximum', { price: 1000 }, [[UP]], '1000', 'not be first'],
        ['a rival equal with room', { price: 1000, maxPrice: UP2 }, [[1000]], String(UP), 'Raised'],
        ['the step landing on the maximum', { price: 1000, maxPrice: UP }, [[1000]], String(UP), 'Raised'],
        ['a rival at the maximum', { price: 1000, maxPrice: UP }, [[UP]], '1000', 'not be first'],
        ['only a maximum', { maxPrice: UP2 }, [[1000]], String(UP), ''],
        ['only a maximum, rival at it', { maxPrice: UP }, [[UP]], String(UP), 'not be first'],
        ['a price between two steps', { price: 1001 }, [[900]], '1000', ''],
    ])('%s', async (name, terms, bids, price, said) => {
        book({ bids });
        await open([line(terms)]);
        await press();
        expect(filled()).toEqual([price, '20']);
        if (said) expect(note()).toContain(said);
        else expect(note()).toBe('');
    });

    test.each([
        ['one step over the maximum', { price: 1000, maxPrice: UP }, [[UP2]], 'over your'],
        ['only a maximum, market past it', { maxPrice: 1000 }, [[UP]], 'over your'],
        ['only a maximum, empty book', { maxPrice: 1000 }, [], 'No buy order is known'],
        ['a price over the maximum', { price: UP, maxPrice: 1000 }, [[900]], 'over its'],
        ['a NaN price', { price: NaN, maxPrice: 1000 }, [[900]], 'cannot be read'],
        ['a zero maximum', { price: 1000, maxPrice: 0 }, [[900]], 'cannot be read'],
        ['a negative price', { price: -5 }, [[900]], 'cannot be read'],
        ['a price as text', { price: '1000' }, [[900]], 'cannot be read'],
        ['a null maximum', { price: 1000, maxPrice: null }, [[900]], 'cannot be read'],
        ['an unknown order type', { price: 1000, form: 'market' }, [[900]], 'cannot be read'],
    ])('%s fills nothing and says why', async (name, terms, bids, said) => {
        book({ bids });
        await open([line(terms)]);
        await press();
        expect(filled()).toEqual(UNTOUCHED);
        expect(note()).toContain(said);
    });

    test('names the figures', async () => {
        book({ bids: [[14_200_000]] });
        await open([line({ maxPrice: 14_100_000 })]);
        await press();
        expect(note()).toBe('Top buy order is 14.2M, over your 14.1M maximum, so nothing was filled');
    });

    test('the player’s own order on top is not outbid', async () => {
        book({ bids: [[1000]] });
        state.listings = [order(5, { id: '1000-0', price: 1000 })];
        await open([line({ price: 1000, maxPrice: UP2 })]);
        await press();
        expect(filled()).toEqual(['1000', '15']);
        expect(note()).toBe('');
    });

    test('with no book loaded the price file is what it is judged by', async () => {
        state.prices[`${CHEESE}@0`] = { ask: 2000, bid: UP2 };
        await open([line({ price: 1000, maxPrice: UP })]);
        await press();
        expect(filled()).toEqual(UNTOUCHED);
        expect(note()).toContain('over your');
    });

    test('two lines for one item that disagree fill nothing', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 }), line({ price: 2000 })]);
        await press();
        expect(filled()).toEqual(UNTOUCHED);
        expect(note()).toContain('different prices');
    });

    test('a sleeping price control is woken, then written, then the amount', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        state.page = { itemHrid: CHEESE, enhancementLevel: 0 };
        tabFor(CHEESE).click();
        openForm('order', { asleep: true });
        expect(amountBox().value).toBe('1');
        await vi.advanceTimersByTimeAsync(1000);
        expect(filled()).toEqual(['1000', '20']);
    });

    test('Next opens one form for a priced line, filled by its terms', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        container.querySelector('[data-mwi-next-item]').click();
        await vi.advanceTimersByTimeAsync(2000);
        expect(state.opened).toHaveLength(1);
        expect(state.opened[0].kind).toBe('order');
        expect(filled()).toEqual(['1000', '20']);
    });
});

describe('a priced Buy Now', () => {
    const terms = { form: 'instant', maxPrice: UP };

    test('takes the price that covers the amount within the maximum', async () => {
        state.settings.market_raiseBuyPriceToCoverQuantity = true;
        book({
            asks: [
                [1000, 8],
                [UP, 50],
                [UP2, 500],
            ],
        });
        await open([line(terms)]);
        await press();
        expect(state.opened[0].kind).toBe('instant');
        expect(filled()).toEqual([String(UP), '20']);
    });

    test('fills only what is offered at or under the maximum', async () => {
        state.settings.market_raiseBuyPriceToCoverQuantity = true;
        book({
            asks: [
                [1000, 8],
                [UP2, 500],
            ],
        });
        await open([line(terms)]);
        await press();
        expect(filled()).toEqual(['1000', '8']);
        expect(note()).toContain('Only 8 offered');
    });

    test.each([
        ['everything offered is over it', { asks: [[UP2, 500]] }, 'over your'],
        ['nothing is offered', {}, 'Nothing is offered'],
        ['another item’s book is loaded', { asks: [[1, 500]], itemHrid: LUMBER }, 'not loaded'],
    ])('fills nothing when %s', async (name, sent, said) => {
        book(sent);
        await open([line(terms)]);
        await press();
        expect(filled()).toEqual(UNTOUCHED);
        expect(note()).toContain(said);
    });
});

describe('the limit binds only what the tool writes', () => {
    test('over the maximum the player types their own price and amount, and they stay', async () => {
        book({ bids: [[UP2]] });
        await open([line({ price: 1000, maxPrice: UP })]);
        await press();
        const confirm = form().querySelector('button');
        for (const [input, value] of [
            [priceBox(), '99999'],
            [amountBox(), '77'],
        ]) {
            input.value = value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        book({ bids: [[900]] });
        fireWatchers(form());
        listings([order(3)]);
        await vi.advanceTimersByTimeAsync(2000);
        expect(filled()).toEqual(['99999', '77']);
        expect(confirm.disabled).toBe(false);
        expect(form().querySelector('button')).toBe(confirm);
        expect(state.confirms).toBe(0);
    });

    test('typing before the price is taken stops the amount from being written', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        state.page = { itemHrid: CHEESE, enhancementLevel: 0 };
        tabFor(CHEESE).click();
        openForm('order');
        priceBox().value = '5555';
        priceBox().dispatchEvent(new Event('input', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(2000);
        expect(filled()).toEqual(['5555', '1']);
    });

    test.each([
        ['the price strategy leaves a priced form alone', { price: 1000 }, 0],
        ['and still fills a plain line’s form', {}, 1],
    ])('%s', async (name, terms, clicks) => {
        state.settings.fillMarketOrderPrice = true;
        autoFillPrice.initialize();
        book({ bids: [[900]] });
        await open([line(terms)]);
        await press();
        if (!clicks) expect(filled()).toEqual(['1000', '20']);
        else openForm('order');
        await vi.advanceTimersByTimeAsync(1000);
        expect(state.bestPriceClicks).toBe(clicks);
    });
});

describe('between the press and the fill', () => {
    test('another item’s form is never filled, and the arming is dropped', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        tabFor(CHEESE).click();
        openForm('order', { itemHrid: LUMBER });
        await vi.advanceTimersByTimeAsync(2000);
        expect(filled()).toEqual(UNTOUCHED);
        closeForm();
        openForm('order', { itemHrid: CHEESE });
        await vi.advanceTimersByTimeAsync(500);
        expect(filled()).toEqual(UNTOUCHED);
    });

    test('a character switch ends it', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        tabFor(CHEESE).click();
        state.characterId = 'char2';
        openForm('order');
        await vi.advanceTimersByTimeAsync(2000);
        expect(filled()[1]).toBe('1');
        expect(state.opened).toHaveLength(1);
    });

    test('a form closed before the price is taken gets no amount', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        state.page = { itemHrid: CHEESE, enhancementLevel: 0 };
        tabFor(CHEESE).click();
        const modal = openForm('order');
        modal.remove();
        await vi.advanceTimersByTimeAsync(2000);
        expect(modal.querySelector('[class*="quantityInputs"] input').value).toBe('1');
    });

    test('a new bill does not inherit the old bill’s price', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        await press();
        closeForm();
        await open([line()]);
        openForm('order');
        await vi.advanceTimersByTimeAsync(1000);
        expect(priceBox().value).toBe('500');
    });
});

describe('forms that are not opened', () => {
    test('an enhanced buy listing is left to the player', async () => {
        await open([line({ itemHrid: SHIELD, count: 2, enhancementLevel: 10, price: 1000 })]);
        await press(SHIELD, 10);
        expect(state.opened).toEqual([]);
        expect(state.toasts[0]).toContain('Manticore Shield +10 by hand');
    });

    test('a line with none of the fields only navigates, as before', async () => {
        await open([line()]);
        await press();
        expect(state.opened).toEqual([]);
        expect(armedQuantity()).toBe(20);
    });

    test('with the form-opening setting off the hand-opened form is still held to the terms', async () => {
        state.settings.market_consumableBuyOpenRecommended = false;
        book({ bids: [[UP2]] });
        await open([line({ price: 1000, maxPrice: UP })]);
        await press();
        expect(state.opened).toEqual([]);
        openForm('order');
        await vi.advanceTimersByTimeAsync(1000);
        expect(filled()).toEqual(UNTOUCHED);
    });
});

test('publishes the line fields it understands', () => {
    expect(missingMaterials.billLineFields).toEqual(['price', 'maxPrice', 'form']);
    expect(Object.isFrozen(missingMaterials.billLineFields)).toBe(true);
});

/** Press the tab and close whatever opened, then open the form by hand */
async function byHand(kind = 'order', options = {}) {
    closeForm();
    const modal = openForm(kind, options);
    await vi.advanceTimersByTimeAsync(1000);
    return modal;
}

describe('the arming ends with its need', () => {
    test('a dismissed priced tab fills no later form', async () => {
        state.settings.market_consumableBuyOpenRecommended = false;
        book({ bids: [[900]] });
        await open([line({ price: 1000 }), line({ itemHrid: LUMBER })]);
        await press();
        tabFor(CHEESE).querySelector('[data-mwi-tab-dismiss]').click();
        await byHand();
        expect(filled()).toEqual(UNTOUCHED);
    });

    test('a tab dismissed while its form is opening opens none', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 }), line({ itemHrid: LUMBER })]);
        tabFor(CHEESE).click();
        tabFor(CHEESE).querySelector('[data-mwi-tab-dismiss]').click();
        await vi.advanceTimersByTimeAsync(1500);
        expect(state.opened).toEqual([]);
    });

    test('a line all on order leaves the price to the normal fill and says why', async () => {
        state.settings.fillMarketOrderPrice = true;
        autoFillPrice.initialize();
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        listings([order(20, { price: 1 })]);
        await press();
        expect(state.toasts).toEqual([
            'All 20 are on order (20 at 1), so nothing was filled. Type an amount to order more, or press "On order" to fill them',
        ]);
        await byHand();
        expect(state.bestPriceClicks).toBe(1);
        expect(amountBox().value).toBe('1');
        expect(note()).toContain('All 20 are on order (20 at 1)');
    });

    test('a line with no price says why too, and its tooltip names the order price', async () => {
        await open([line()]);
        expect(tabFor(CHEESE).title).toBe('');
        listings([order(20, { price: 1 })]);
        expect(tabFor(CHEESE).title).toBe('Your buy orders: 20 at 1');
        await press();
        expect(state.toasts[0]).toContain('All 20 are on order (20 at 1)');
        await byHand();
        expect(amountBox().value).toBe('1');
        expect(note()).toContain('All 20 are on order');
        listings([]);
        expect(tabFor(CHEESE).hasAttribute('title')).toBe(false);
    });

    test('leaving the marketplace drops the price of a bill opened with the button setting off', async () => {
        missingMaterials.cleanup();
        state.settings.market_consumableBuyOpenRecommended = false;
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        await press();
        container.querySelectorAll('[data-mwi-custom-tab]').forEach((tab) => tab.remove());
        await vi.advanceTimersByTimeAsync(4000);
        await byHand();
        expect(filled()).toEqual(UNTOUCHED);
        missingMaterials.cleanup();
    });
});

describe('reasons and limits', () => {
    test.each([
        ['a price of 1', { price: 1 }],
        ['a maximum of 1', { price: 1, maxPrice: 1 }],
    ])('%s is not an order the game takes, and says so', async (name, terms) => {
        book({ bids: [] });
        await open([line(terms)]);
        await press();
        expect(filled()).toEqual(UNTOUCHED);
        expect(note()).toContain('No valid price');
    });

    test('a line with terms and one without share the terms', async () => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 }), line({ count: 5 })]);
        await press();
        expect(filled()).toEqual(['1000', '25']);
        expect(note()).toBe('');
    });

    test.each([
        ['5000', "The form's price is 5.0K, over your 1.0K price, so no amount was filled"],
        ['', 'could not be checked'],
    ])('a price read back as "%s" is reported as it is', async (readBack, said) => {
        book({ bids: [[900]] });
        await open([line({ price: 1000 })]);
        state.page = { itemHrid: CHEESE, enhancementLevel: 0 };
        tabFor(CHEESE).click();
        openForm('order');
        priceBox().addEventListener('keydown', () => {
            priceBox().value = readBack;
        });
        await vi.advanceTimersByTimeAsync(1000);
        expect(amountBox().value).toBe('1');
        expect(note()).toContain(said);
    });

    const enhanced = () => line({ itemHrid: SHIELD, count: 2, enhancementLevel: 10, form: 'instant', price: 1000 });

    test('an enhanced Buy Now at the line level is filled', async () => {
        book({ itemHrid: SHIELD, level: 10, asks: [[1000, 5]] });
        await open([enhanced()]);
        await press(SHIELD, 10);
        expect(filled()).toEqual(['1000', '2']);
    });

    test('an enhanced Buy Now whose level cannot be read is left alone and says so', async () => {
        state.settings.market_consumableBuyOpenRecommended = false;
        book({ itemHrid: SHIELD, level: 10, asks: [[1000, 5]] });
        await open([enhanced()]);
        await press(SHIELD, 10);
        await byHand('instant', { level: 0 });
        expect(filled()).toEqual(UNTOUCHED);
        expect(note()).toContain('level could not be read');
    });
});
