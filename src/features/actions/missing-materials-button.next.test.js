/** @vitest-environment happy-dom
 *
 * The Next control on the missing-material tabs: one press opens one item still short, with its buy form and
 * amount, and never presses anything inside a form. Opened through `openMaterialsList` and pressed for real.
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
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? key === 'actions_missingMaterialsButton_countOrders',
        getSettingValue: (key, fallback) => fallback,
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
const { default: realShortcuts } = await import('../market/marketplace-shortcuts.js');

const ESSENCE = '/items/alchemy_essence';
const CHEESE = '/items/cheese';
const LUMBER = '/items/lumber';
const SHIELD = '/items/manticore_shield';

const BILL = [
    { itemHrid: ESSENCE, count: 71000 },
    { itemHrid: CHEESE, count: 12 },
    { itemHrid: LUMBER, count: 3 },
];

let container;
let shortcuts;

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

/** A buy form whose confirm button must never be pressed by anything here */
function openForm(kind) {
    const modal = document.createElement('div');
    modal.className = 'Modal_modalContainer__x';
    const confirm = document.createElement('button');
    confirm.textContent = kind === 'instant' ? 'Buy' : 'Post Buy Listing';
    confirm.addEventListener('click', () => state.confirms++);
    modal.appendChild(confirm);
    // On screen
    modal.getClientRects = () => [{}];
    document.body.appendChild(modal);
    state.opened.push({ kind, ...state.page });
}

const closeForm = () => document.querySelector('[class*="Modal_modalContainer"]')?.remove();

/** The shortcuts' own contract: reject when cancelled, press only once ready, time out otherwise */
function fakeShortcuts({ noOffers = false } = {}) {
    const press = (kind, isCancelled, isReady) => {
        if (isCancelled?.()) return Promise.reject(new Error('Cancelled'));
        if (isReady && !isReady()) return Promise.reject(new Error('Timeout'));
        openForm(kind);
        return Promise.resolve();
    };
    return {
        currentMarketItem: () => state.page,
        clickInstantActionButton: vi.fn((text, timeout, isCancelled, isReady) =>
            noOffers ? Promise.reject(new Error('Timeout')) : press('instant', isCancelled, isReady)
        ),
        clickListingButton: vi.fn((text, cls, timeout, isCancelled, isReady) => press('order', isCancelled, isReady)),
    };
}

const next = () => container.querySelector('[data-mwi-next-item]');
const label = () => next().querySelector('[class*="TabsComponent_badge"] > div > div').textContent;
const tabFor = (itemHrid, level = 0) =>
    container.querySelector(`[data-item-hrid="${itemHrid}"][data-enhancement-level="${level}"]`);
const armedQuantity = () => state.armed?.fn();

/** Press the real control and let the beat before the form pass */
async function press(init = {}) {
    next().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    await vi.advanceTimersByTimeAsync(500);
}

async function open(lines = BILL) {
    const opening = openMaterialsList(lines);
    await vi.advanceTimersByTimeAsync(500);
    await opening;
}

/** Stock arrives: redraw the badges the way the live listener does, through the tab's data attribute */
function setMissing(itemHrid, missing) {
    tabFor(itemHrid).setAttribute('data-missing-quantity', String(missing));
    next().dispatchEvent(new Event('mwi-tabs-updated'));
}

const order = (itemHrid, quantity, extra = {}) => ({
    id: `${itemHrid}-${quantity}`,
    isSell: false,
    itemHrid,
    enhancementLevel: 0,
    orderQuantity: quantity,
    filledQuantity: 0,
    unclaimedItemCount: 0,
    status: '/market_listing_status/active',
    ...extra,
});

beforeEach(() => {
    vi.useFakeTimers();
    state.inventory = [];
    state.listings = [];
    state.characterId = 'char1';
    state.gameMode = 'standard';
    state.page = null;
    state.armed = null;
    state.opened = [];
    state.toasts = [];
    state.confirms = 0;
    state.settings = { market_consumableBuyOpenRecommended: true };
    state.items = {
        [ESSENCE]: { name: 'Alchemy Essence', isTradable: true },
        [CHEESE]: { name: 'Cheese', isTradable: true },
        [LUMBER]: { name: 'Lumber', isTradable: true },
        [SHIELD]: { name: 'Manticore Shield', isTradable: true },
    };
    state.prices = {
        [`${ESSENCE}@0`]: { ask: 100, bid: 99 },
        [`${CHEESE}@0`]: { ask: 100, bid: 50 },
    };
    buildDom();
    shortcuts = fakeShortcuts();
    window.Toolasha = { Market: { marketplaceShortcuts: shortcuts } };
});

afterEach(() => {
    vi.useRealTimers();
    delete window.Toolasha;
});

describe('Next on the missing-material tabs', () => {
    test('sits before × All and walks the items in row order, one form a press', async () => {
        await open();
        expect(next().nextElementSibling.hasAttribute('data-mwi-clear-all-tab')).toBe(true);
        expect(label()).toBe('Next ▸Alchemy Essence· 1 of 3');

        await press();
        // A thin spread is bought now
        expect(state.opened).toEqual([{ kind: 'instant', itemHrid: ESSENCE, enhancementLevel: 0 }]);
        expect([state.armed.itemHrid, armedQuantity()]).toEqual([ESSENCE, 71000]);
        expect(label()).toBe('Next ▸Cheese· 2 of 3');
        closeForm();

        await press();
        // A wide one is an order
        expect(state.opened[1]).toEqual({ kind: 'order', itemHrid: CHEESE, enhancementLevel: 0 });
        expect([state.armed.itemHrid, armedQuantity()]).toEqual([CHEESE, 12]);
        closeForm();

        await press();
        // Nothing priced: Buy Now is tried, as the walk does
        expect(state.opened[2].itemHrid).toBe(LUMBER);
        closeForm();

        // Still short, so it comes round again
        expect(label()).toBe('Next ▸Alchemy Essence· 1 of 3');
        await press();
        expect(state.opened[3].itemHrid).toBe(ESSENCE);
        expect(state.confirms).toBe(0);
    });

    test('an item bought in between is skipped', async () => {
        await open();
        await press();
        closeForm();
        setMissing(CHEESE, 0);
        expect(label()).toBe('Next ▸Lumber· 2 of 2');
        await press();
        expect(state.opened[1].itemHrid).toBe(LUMBER);
    });

    test('stock arriving over the socket moves the label on', async () => {
        await open();
        state.inventory = [{ itemHrid: ESSENCE, enhancementLevel: 0, count: 71000 }];
        state.onMessage({ type: 'items_updated', endCharacterItems: state.inventory });
        await vi.advanceTimersByTimeAsync(0);
        expect(label()).toBe('Next ▸Cheese· 1 of 2');
    });

    test('an item the game data does not mark tradable is skipped, not stuck on', async () => {
        delete state.items[ESSENCE];
        await open();
        expect(label()).toBe('Next ▸Cheese· 1 of 2');
    });

    test('a window that opens during the wait ends the press, even once it closes', async () => {
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(100);
        const modal = document.createElement('div');
        modal.className = 'Modal_modalContainer__y';
        modal.appendChild(document.createElement('div'));
        modal.getClientRects = () => [{}];
        document.body.appendChild(modal);
        await vi.advanceTimersByTimeAsync(500);
        modal.remove();
        await vi.advanceTimersByTimeAsync(5000);
        expect(state.opened).toEqual([]);
    });

    test.each([
        ['an order is the better buy', { ask: 100, bid: 50 }, false],
        ['nothing is for sale', { ask: 100, bid: 99 }, true],
    ])('an enhanced line never opens a buy listing: %s', async (name, price, noOffers) => {
        window.Toolasha.Market.marketplaceShortcuts = fakeShortcuts({ noOffers });
        state.prices[`${SHIELD}@10`] = price;
        await open([{ itemHrid: SHIELD, count: 2, enhancementLevel: 10 }]);
        await press();
        expect(state.opened).toEqual([]);
        expect(armedQuantity()).toBe(2);
        expect(next().textContent).toContain('by hand');
    });

    test('an order out for the whole shortfall counts as handled', async () => {
        state.listings = [order(ESSENCE, 71000)];
        await open();
        expect(label()).toBe('Next ▸Cheese· 1 of 2');
        await press();
        expect(state.opened[0].itemHrid).toBe(CHEESE);
    });

    test('with open orders not counted, a line all on order is offered and filled in full', async () => {
        state.settings.actions_missingMaterialsButton_countOrders = false;
        state.listings = [order(CHEESE, 12)];
        await open([{ itemHrid: CHEESE, count: 12 }]);
        expect(label()).toBe('Next ▸Cheese· 1 of 1');
        await press();
        expect(armedQuantity()).toBe(12);
    });

    test('an order for fewer units does not cover the line, and the control says so', async () => {
        state.listings = [order(CHEESE, 5)];
        await open([{ itemHrid: CHEESE, count: 12 }]);
        expect(label()).toBe('Next ▸Cheese· 1 of 1');
        expect(next().textContent).toContain('5 of these already on order');
        await press();
        expect(armedQuantity()).toBe(7);
        expect(next().title).toContain('5 of these are already on order; Next fills the other 7.');
        // The tab's attribute stays the whole shortfall; a plain click on it fills what is not on order too
        expect(tabFor(CHEESE).getAttribute('data-missing-quantity')).toBe('12');
        tabFor(CHEESE).click();
        expect(armedQuantity()).toBe(7);
    });

    test('the amount is worked out again when the form is filled', async () => {
        state.listings = [order(CHEESE, 5)];
        await open([{ itemHrid: CHEESE, count: 12 }]);
        await press();
        // Three of the order filled and are in the bag: two are still coming, nine are short
        state.listings = [order(CHEESE, 5, { filledQuantity: 3 })];
        setMissing(CHEESE, 9);
        expect(armedQuantity()).toBe(7);
        // Cancelled: nothing is coming
        state.listings = [];
        expect(armedQuantity()).toBe(9);
    });

    test('a line an order comes to cover during the wait is not opened, and the control moves on', async () => {
        await open();
        next().click();
        state.listings = [order(ESSENCE, 71000)];
        await vi.advanceTimersByTimeAsync(500);
        expect(state.opened).toEqual([]);
        expect(armedQuantity()).toBe(0);
        expect(label()).toBe('Next ▸Cheese· 1 of 2');
    });

    test('an empty or unseen leftover window does not block a press', async () => {
        const empty = document.createElement('div');
        empty.className = 'Modal_modalContainer__z';
        empty.getClientRects = () => [{}];
        const unseen = document.createElement('div');
        unseen.className = 'Modal_modalContainer__w';
        unseen.appendChild(document.createElement('div'));
        unseen.getClientRects = () => [];
        document.body.append(empty, unseen);
        await open();
        await press();
        expect(state.opened).toHaveLength(1);
    });

    test('the form setting names Next too', async () => {
        const { settingsGroups } = await import('../../core/settings-schema.js');
        const setting = Object.values(settingsGroups)
            .map((group) => group.settings?.market_consumableBuyOpenRecommended)
            .find(Boolean);
        expect(setting.label).toContain('Missing Mats Next');
        expect(setting.help).toContain('Missing Mats Next');
    });

    test('an order the bill was already netted by is not counted twice', async () => {
        state.listings = [order(CHEESE, 400)];
        await open([{ itemHrid: CHEESE, count: 300, onOrder: 400 }]);
        expect(label()).toBe('Next ▸Cheese· 1 of 1');
        expect(next().textContent).not.toContain('already on order');
        await press();
        expect(armedQuantity()).toBe(300);
    });

    test('+0 and +10 of one item are two lines, each opened at its own level and matched to its own order', async () => {
        state.listings = [order(SHIELD, 1)];
        await open([
            { itemHrid: SHIELD, count: 1 },
            { itemHrid: SHIELD, count: 2, enhancementLevel: 10 },
        ]);
        expect(label()).toBe('Next ▸Manticore Shield +10· 1 of 1');
        await press();
        expect(state.opened[0]).toMatchObject({ itemHrid: SHIELD, enhancementLevel: 10 });
        expect(armedQuantity()).toBe(2);
    });

    test('duplicates of one item are one line', async () => {
        await open([
            { itemHrid: CHEESE, count: 5 },
            { itemHrid: CHEESE, count: 7 },
        ]);
        expect(label()).toBe('Next ▸Cheese· 1 of 1');
    });

    test('everything handled: All set, dimmed, and the hover says which is which', async () => {
        state.listings = [order(LUMBER, 3)];
        await open();
        setMissing(ESSENCE, 0);
        setMissing(CHEESE, 0);
        expect(label()).toBe('All set');
        expect(next().style.opacity).toBe('0.5');
        expect(next().title).toBe('In hand: Alchemy Essence, Cheese\nBuy order out: Lumber');
        await press();
        expect(state.opened).toEqual([]);
    });

    test('a tab closed by its × is dropped', async () => {
        await open();
        await press();
        closeForm();
        tabFor(CHEESE).querySelector('[data-mwi-tab-dismiss]').click();
        await vi.advanceTimersByTimeAsync(0);
        expect(label()).toBe('Next ▸Lumber· 2 of 2');
        await press();
        expect(state.opened[1].itemHrid).toBe(LUMBER);
    });

    test('closing the current tab during the wait opens nothing and disarms', async () => {
        await open();
        next().click();
        tabFor(ESSENCE).querySelector('[data-mwi-tab-dismiss]').click();
        await vi.advanceTimersByTimeAsync(500);
        expect(state.opened).toEqual([]);
        expect(state.armed).toBeNull();
    });

    test('a bill replaced during the wait opens nothing and arms nothing', async () => {
        await open();
        next().click();
        const replacing = openMaterialsList([{ itemHrid: CHEESE, count: 1 }]);
        await vi.advanceTimersByTimeAsync(1000);
        await replacing;
        expect(state.opened).toEqual([]);
        expect(state.armed).toBeNull();
    });

    test('a character switch during the wait opens nothing and arms nothing', async () => {
        await open();
        next().click();
        state.characterId = 'char2';
        await vi.advanceTimersByTimeAsync(500);
        expect(state.opened).toEqual([]);
        expect(state.armed).toBeNull();
    });

    test('another tab pressed during the wait wins: one form at most, for that tab', async () => {
        await open();
        next().click();
        tabFor(LUMBER).click();
        await vi.advanceTimersByTimeAsync(500);
        expect(state.opened).toEqual([]);
        expect(state.armed.itemHrid).toBe(LUMBER);
    });

    test('a marketplace page still on another item is never pressed on', async () => {
        await open();
        const game = document.getElementById('root')._reactRootContainer.current.stateNode;
        game.handleGoToMarketplace = () => {};
        state.page = { itemHrid: CHEESE, enhancementLevel: 0 };
        await press();
        expect(state.opened).toEqual([]);
        expect(state.toasts[0]).toContain('Alchemy Essence');
    });

    test('a held Enter and a double click are one press', async () => {
        await open();
        const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
        expect(next().dispatchEvent(held)).toBe(false);
        next().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        next().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
        await vi.advanceTimersByTimeAsync(500);
        expect(state.opened).toHaveLength(1);
        expect(label()).toBe('Next ▸Cheese· 2 of 3');
    });

    test('with a window open it neither navigates nor closes it', async () => {
        await open();
        await press();
        const page = state.page;
        await press();
        expect(state.page).toBe(page);
        expect(state.opened).toHaveLength(1);
        expect(document.querySelector('[class*="Modal_modalContainer"]')).not.toBeNull();
        expect(next().textContent).toContain('Close the open window first');
    });

    test('nothing for sale: a buy listing instead', async () => {
        window.Toolasha.Market.marketplaceShortcuts = fakeShortcuts({ noOffers: true });
        await open();
        await press();
        expect(state.opened).toEqual([{ kind: 'order', itemHrid: ESSENCE, enhancementLevel: 0 }]);
    });

    test.each([
        ['the setting off', () => (state.settings.market_consumableBuyOpenRecommended = false)],
        ['an Iron Cow', () => (state.gameMode = 'ironcow')],
        ['no shortcuts module', () => delete window.Toolasha],
    ])('%s: a press selects the tab with the amount armed, and opens no form', async (name, arrange) => {
        await open();
        arrange();
        await press();
        expect(state.page).toEqual({ itemHrid: ESSENCE, enhancementLevel: 0 });
        expect(armedQuantity()).toBe(71000);
        expect(state.opened).toEqual([]);
        await press();
        expect(state.page.itemHrid).toBe(CHEESE);
    });

    test('a tab clicked by hand is where the next press goes on from', async () => {
        await open();
        tabFor(CHEESE).click();
        await press();
        expect(state.opened[0].itemHrid).toBe(LUMBER);
    });

    test('× All takes it with the row', async () => {
        await open();
        container.querySelector('[data-mwi-clear-all-tab]').click();
        expect(next()).toBeNull();
        // A new row starts at the top again
        await open();
        expect(label()).toBe('Next ▸Alchemy Essence· 1 of 3');
    });

    test('is hidden while the guided walk is buying', async () => {
        await open();
        const css = [...document.querySelectorAll('style')].map((el) => el.textContent).join('');
        expect(css).toContain('html[data-mwi-walk-buying] [data-mwi-next-item] { display: none !important; }');
    });
});

/** A buy form as the game draws one for an item at a level, handed to the autofill's observer */
function handOpenForm(itemHrid, level) {
    const modal = document.createElement('div');
    modal.className = 'Modal_modalContainer__f';
    modal.getClientRects = () => [{}];
    const slug = itemHrid.split('/').pop();
    const field = level === null ? '' : `<div>Enhancement Level<input type="text" data-level value="${level}"></div>`;
    modal.innerHTML =
        '<div class="MarketplacePanel_header__x">Buy Listing</div>' +
        `<div class="Item_itemContainer__x"><svg><use href="items_sprite.svg#${slug}"></use></svg></div>` +
        `${field}<div class="MarketplacePanel_quantityInputs__x">Quantity<input type="text" data-qty value="1"></div>`;
    document.body.appendChild(modal);
    Object.values(state.modalWatchers).forEach((watch) => watch(modal));
    const quantity = modal.querySelector('[data-qty]').value;
    modal.remove();
    return quantity;
}

describe('the armed amount is for one item at one level', () => {
    beforeEach(() => {
        missingMaterials.initialize();
    });
    afterEach(() => {
        missingMaterials.cleanup();
    });

    test('a +10 amount is not typed into a +0 form, and a +0 one not into a +10 form', async () => {
        await open([
            { itemHrid: SHIELD, count: 3 },
            { itemHrid: SHIELD, count: 2, enhancementLevel: 10 },
        ]);
        tabFor(SHIELD, 10).click();
        expect(handOpenForm(SHIELD, 0)).toBe('1');
        // The arming stands: the right form still gets it
        expect(handOpenForm(SHIELD, 10)).toBe('2');
        tabFor(SHIELD).click();
        expect(handOpenForm(SHIELD, 10)).toBe('1');
        expect(handOpenForm(SHIELD, 0)).toBe('3');
        // A form with no level to read is filled as it always was
        expect(handOpenForm(SHIELD, null)).toBe('3');
    });

    test('Next arms its item at its level', async () => {
        await open([{ itemHrid: SHIELD, count: 2, enhancementLevel: 10 }]);
        await press();
        closeForm();
        expect(handOpenForm(SHIELD, 0)).toBe('1');
        expect(handOpenForm(SHIELD, 10)).toBe('2');
    });
});

/** The shortcuts' own polling, pressing real buttons on the page */
function polledShortcuts({ instant = true, listing = true } = {}) {
    if (instant) {
        const buy = document.createElement('button');
        buy.innerHTML = '<div class="MarketplacePanel_actionButtonText__x">Buy</div>';
        buy.addEventListener('click', () => openForm('instant'));
        document.body.appendChild(buy);
    }
    if (listing) {
        const create = document.createElement('button');
        create.className = 'Button_buy__x';
        create.textContent = '+ New Buy Listing';
        create.addEventListener('click', () => openForm('order'));
        document.body.appendChild(create);
    }
    return {
        currentMarketItem: () => state.page,
        clickInstantActionButton: (...args) => realShortcuts.clickInstantActionButton(...args),
        clickListingButton: (...args) => realShortcuts.clickListingButton(...args),
    };
}

const game = () => document.getElementById('root')._reactRootContainer.current.stateNode;

/** A click the player made, which a script's `.click()` is not */
function playerClick(element) {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'isTrusted', { value: true });
    element.dispatchEvent(event);
}

describe('a press the player overtakes', () => {
    test.each([
        ['a native tab', () => container.children[1].click()],
        ['another script tab', () => container.querySelector('[data-mwi-clear-all-tab]').previousSibling],
        ['a click elsewhere in the marketplace', () => playerClick(document.body)],
        ['another item opened', () => game().handleGoToMarketplace(SHIELD, 0)],
    ])('%s during the beat before the form ends it', async (name, overtake) => {
        window.Toolasha.Market.marketplaceShortcuts = polledShortcuts();
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(100);
        if (name === 'another script tab') {
            const other = nativeTab('Ledger');
            container.appendChild(other);
            other.click();
        } else overtake();
        // The player comes back to the first item: nothing must still be waiting to open
        await vi.advanceTimersByTimeAsync(600);
        game().handleGoToMarketplace(ESSENCE, 0);
        await vi.advanceTimersByTimeAsync(7000);
        expect(state.opened).toEqual([]);
        expect(state.toasts).toEqual([]);
    });

    test('a native tab during the polling ends it, with no toast about a filled amount', async () => {
        window.Toolasha.Market.marketplaceShortcuts = polledShortcuts({ instant: false, listing: false });
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(1000);
        container.children[1].click();
        await vi.advanceTimersByTimeAsync(8000);
        expect(state.armed).toBeNull();
        expect(state.toasts).toEqual([]);
    });

    test('left alone, the polled press opens the form', async () => {
        window.Toolasha.Market.marketplaceShortcuts = polledShortcuts();
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(1000);
        expect(state.opened).toEqual([{ kind: 'instant', itemHrid: ESSENCE, enhancementLevel: 0 }]);
    });

    test('a press ending on a replaced bill leaves a later tab click armed', async () => {
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(100);
        const replacing = openMaterialsList([{ itemHrid: CHEESE, count: 4 }]);
        await vi.advanceTimersByTimeAsync(250);
        await replacing;
        tabFor(CHEESE).click();
        await vi.advanceTimersByTimeAsync(1000);
        expect([state.armed?.itemHrid, armedQuantity()]).toEqual([CHEESE, 4]);
    });
});

describe('turning Missing Mats off', () => {
    test('a row pinned by another panel is not left busy when the timers are cleared', async () => {
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(100);
        const tabs = [tabFor(ESSENCE), tabFor(CHEESE)];
        const own = missingMaterials.createNextMaterialControl({
            referenceTab: container.children[0],
            getTabs: () => tabs,
            owner: 'house-cost',
            isCurrent: () => true,
            arm: () => {},
            disarm: () => {},
        });
        container.querySelectorAll('[data-mwi-next-item]').forEach((el) => el.remove());
        container.appendChild(own);
        own.click();
        await vi.advanceTimersByTimeAsync(100);
        missingMaterials.cleanup();
        // cleanup() takes Missing Mats' own tabs with it; the house's stay on its row
        container.append(...tabs, own);
        await vi.advanceTimersByTimeAsync(8000);
        closeForm();
        state.opened = [];
        own.click();
        await vi.advanceTimersByTimeAsync(1000);
        expect(state.opened).toHaveLength(1);
    });

    test('a press on its own row opens nothing once turned off mid-wait', async () => {
        window.Toolasha.Market.marketplaceShortcuts = polledShortcuts();
        await open();
        next().click();
        await vi.advanceTimersByTimeAsync(100);
        missingMaterials.cleanup();
        await vi.advanceTimersByTimeAsync(8000);
        expect(state.opened).toEqual([]);
        expect(state.armed).toBeNull();
    });

    test('takes the hide rule with it, and on again brings it back', async () => {
        missingMaterials.initialize();
        await open();
        expect(document.getElementById('mwi-next-material-style')).not.toBeNull();
        missingMaterials.cleanup();
        expect(document.getElementById('mwi-next-material-style')).toBeNull();
        missingMaterials.initialize();
        await open();
        expect(document.getElementById('mwi-next-material-style')).not.toBeNull();
        missingMaterials.cleanup();
    });
});

describe('a double click and words', () => {
    test('with no form to open, a quick second press is a press', async () => {
        state.settings.market_consumableBuyOpenRecommended = false;
        await open();
        next().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        next().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
        expect(state.page.itemHrid).toBe(CHEESE);
    });

    test('uncollected units on an enhanced line are not called only on order', async () => {
        state.listings = [
            order(SHIELD, 1, { enhancementLevel: 10, filledQuantity: 1, unclaimedItemCount: 1, status: 'filled' }),
        ];
        await open([{ itemHrid: SHIELD, count: 2, enhancementLevel: 10 }]);
        expect(next().textContent).toContain('1 of these already on order or waiting to be collected');
        expect(next().title).toContain('on order or waiting to be collected; Next fills the other 1.');
    });

    test('the setting help says Next still sets the amount when off', async () => {
        const { settingsGroups } = await import('../../core/settings-schema.js');
        const setting = Object.values(settingsGroups)
            .map((group) => group.settings?.market_consumableBuyOpenRecommended)
            .find(Boolean);
        expect(setting.help).toContain('Next only selects it, with the amount set');
        expect(setting.help.length).toBeLessThanOrEqual(300);
    });
});
