/** @vitest-environment happy-dom */

/**
 * Market Item Hop — stepping between marketplace items without the round trip through the grid.
 *
 * The guards get more attention than the happy path on purpose: a document-level keydown that
 * fires when it should not swallows typing, which is a far worse failure than the tedium the
 * feature removes.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { NAV_ROW_WRAP_STYLE_ID, OUR_NAV_ROW_ITEMS } from '../../utils/market-nav-row.js';

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    settingOn: true,
    itemDetailMap: { '/items/plank': {}, '/items/sword': {}, '/items/cheese': {}, '/items/gem': {} },
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => mocks.settingOn } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ itemDetailMap: mocks.itemDetailMap }) },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: mocks.navigate }));

const { default: itemHop } = await import('./market-item-hop.js');

const GRID_ITEMS = ['plank', 'sword', 'cheese'];

/** Draw the marketplace with the item grid showing, the way the game does. */
function drawGrid({ hidden = [] } = {}) {
    const tiles = GRID_ITEMS.map(
        (id) =>
            `<div class="Item_itemContainer__x" style="${hidden.includes(id) ? 'display: none' : ''}">
                <svg><use href="/static/media/items_sprite.svg#${id}"></use></svg>
            </div>`
    ).join('');
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketplacePanel__a">
            <div class="MarketplacePanel_marketItems__b">${tiles}</div>
        </div>
    `;
}

/**
 * Draw one item's order-book page, the view the grid is replaced by.
 * @param {string} spriteId - Icon sprite id, e.g. 'sword'
 */
function drawItemPage(spriteId) {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketplacePanel__a">
            <div class="MarketplacePanel_currentItem__c">
                <svg><use href="/static/media/items_sprite.svg#${spriteId}"></use></svg>
            </div>
            <div class="MarketplacePanel_marketNavButtonContainer__d">
                <button id="native-back">View All Items</button>
                <button id="native-refresh">Refresh</button>
            </div>
        </div>
    `;
}

/**
 * Press a key at the document level.
 * @param {string} key - `event.key` value
 * @param {Object} [init] - Extra KeyboardEventInit fields (modifiers, target overrides)
 * @returns {KeyboardEvent} The dispatched event, so `defaultPrevented` can be read
 */
function press(key, init = {}) {
    const { target = document.body, ...rest } = init;
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...rest });
    target.dispatchEvent(event);
    return event;
}

/** Run the module's DOM pass synchronously, without waiting on MutationObserver delivery. */
function settle() {
    itemHop._update();
}

/** Walk the grid then open one item, which is how a user reaches an order book. */
function openFromGrid(spriteId, gridOptions) {
    drawGrid(gridOptions);
    settle();
    drawItemPage(spriteId);
    settle();
}

describe('Market Item Hop', () => {
    beforeEach(() => {
        mocks.settingOn = true;
        mocks.navigate.mockClear();
        itemHop.initialize();
    });

    afterEach(() => {
        itemHop.cleanup();
        document.body.innerHTML = '';
    });

    describe('stepping', () => {
        test(']  opens the next item in the grid order', () => {
            openFromGrid('plank');
            const event = press(']');
            expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 0);
            expect(event.defaultPrevented).toBe(true);
        });

        test('[ opens the previous item', () => {
            openFromGrid('cheese');
            press('[');
            expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 0);
        });

        test('stops at the ends rather than wrapping', () => {
            openFromGrid('plank');
            expect(press('[').defaultPrevented).toBe(false);
            openFromGrid('cheese');
            expect(press(']').defaultPrevented).toBe(false);
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('skips items the grid filter hid', () => {
            openFromGrid('plank', { hidden: ['sword'] });
            press(']');
            expect(mocks.navigate).toHaveBeenCalledWith('/items/cheese', 0);
        });

        test('a marketplace retained behind another game tab ignores the step and Escape keys', () => {
            openFromGrid('plank');
            const panel = document.querySelector('[class*="MarketplacePanel_marketplacePanel"]');
            const wrapper = document.createElement('div');
            wrapper.className = 'TabPanel_tabPanel__x TabPanel_hidden__y';
            panel.parentNode.insertBefore(wrapper, panel);
            wrapper.appendChild(panel);
            expect(press(']').defaultPrevented).toBe(false);
            expect(press('Escape').defaultPrevented).toBe(false);

            wrapper.className = 'TabPanel_tabPanel__x';
            wrapper.style.display = 'none';
            expect(press(']').defaultPrevented).toBe(false);
            expect(mocks.navigate).not.toHaveBeenCalled();

            wrapper.style.display = '';
            expect(press(']').defaultPrevented).toBe(true);
        });

        test('a hidden retained marketplace earlier in the document does not mask the visible one', () => {
            openFromGrid('plank');
            const panel = document.querySelector('[class*="MarketplacePanel_marketplacePanel"]');
            const stale = document.createElement('div');
            stale.className = 'TabPanel_tabPanel__x TabPanel_hidden__y';
            stale.appendChild(panel.cloneNode(true));
            panel.parentNode.insertBefore(stale, panel);
            expect(press(']').defaultPrevented).toBe(true);
        });

        test('does nothing for an item that was not in the grid', () => {
            drawGrid();
            settle();
            drawItemPage('gem');
            settle();
            press(']');
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('Escape presses the game’s own back button', () => {
            openFromGrid('sword');
            const back = document.getElementById('native-back');
            const clicked = vi.fn();
            back.addEventListener('click', clicked);
            expect(press('Escape').defaultPrevented).toBe(true);
            expect(clicked).toHaveBeenCalled();
        });

        test('Escape is left to a modal while one is open', () => {
            openFromGrid('sword');
            document.body.insertAdjacentHTML('beforeend', '<div class="Modal_modalContainer__z"></div>');
            expect(press('Escape').defaultPrevented).toBe(false);
        });

        test('Escape finds the back button by position when the client is not in English', () => {
            openFromGrid('sword');
            const container = document.querySelector('[class*="MarketplacePanel_marketNavButtonContainer"]');
            // Translated labels: neither "View All Items" nor "Refresh" appears anywhere, so only
            // the structural (first-of-two) anchor can find the back button.
            container.innerHTML =
                '<button id="native-back">Alle Artikel ansehen</button><button id="native-refresh">Aktualisieren</button>';
            const back = document.getElementById('native-back');
            const clicked = vi.fn();
            back.addEventListener('click', clicked);
            expect(press('Escape').defaultPrevented).toBe(true);
            expect(clicked).toHaveBeenCalled();
        });

        test('Escape falls through to the text match when the row is not the expected two buttons', () => {
            openFromGrid('sword');
            const container = document.querySelector('[class*="MarketplacePanel_marketNavButtonContainer"]');
            // A third native button breaks the positional assumption; text matching still finds
            // "View All Items" among the three.
            container.innerHTML =
                '<button id="native-back">View All Items</button>' +
                '<button id="native-refresh">Refresh</button>' +
                '<button id="native-star">Favorite</button>';
            const back = document.getElementById('native-back');
            const clicked = vi.fn();
            back.addEventListener('click', clicked);
            expect(press('Escape').defaultPrevented).toBe(true);
            expect(clicked).toHaveBeenCalled();
        });

        test('Escape does nothing, rather than guessing, when no back button can be found', () => {
            openFromGrid('sword');
            const container = document.querySelector('[class*="MarketplacePanel_marketNavButtonContainer"]');
            // Neither position (three buttons) nor text (every one reads "Refresh") resolves.
            container.innerHTML =
                '<button id="native-a">Refresh</button><button id="native-b">Refresh</button><button id="native-c">Refresh</button>';
            expect(press('Escape').defaultPrevented).toBe(false);
        });
    });

    describe('guards', () => {
        test('does nothing while typing in an input', () => {
            openFromGrid('plank');
            const input = document.createElement('input');
            document.body.appendChild(input);
            input.focus();
            expect(press(']', { target: input }).defaultPrevented).toBe(false);
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('does nothing while typing in a textarea or contenteditable', () => {
            openFromGrid('plank');
            document.body.insertAdjacentHTML(
                'beforeend',
                '<textarea id="ta"></textarea><div contenteditable="true" id="ce"><span id="inner">x</span></div>'
            );
            press(']', { target: document.getElementById('ta') });
            press(']', { target: document.getElementById('inner') });
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('does nothing when a modifier is held', () => {
            openFromGrid('plank');
            press(']', { ctrlKey: true });
            press(']', { altKey: true });
            press(']', { metaKey: true });
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('does nothing during IME composition', () => {
            openFromGrid('plank');
            press(']', { isComposing: true });
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('does nothing when the marketplace is closed', () => {
            drawGrid();
            settle();
            document.body.innerHTML = '<div class="SomeOtherPanel_x"></div>';
            press(']');
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('does nothing on the grid view itself', () => {
            drawGrid();
            settle();
            press(']');
            expect(mocks.navigate).not.toHaveBeenCalled();
        });

        test('does nothing when the setting is off', () => {
            itemHop.cleanup();
            mocks.settingOn = false;
            itemHop.initialize();
            openFromGrid('plank');
            press(']');
            expect(mocks.navigate).not.toHaveBeenCalled();
            expect(document.getElementById('mwi-item-hop-next')).toBeNull();
        });
    });

    describe('buttons', () => {
        test('injects a disabled-at-the-ends pair showing the position', () => {
            openFromGrid('plank');
            const prev = document.getElementById('mwi-item-hop-prev');
            const next = document.getElementById('mwi-item-hop-next');
            expect(prev.disabled).toBe(true);
            expect(next.disabled).toBe(false);
            expect(next.textContent).toContain('1/3');

            next.click();
            expect(mocks.navigate).toHaveBeenCalledWith('/items/sword', 0);
        });

        test('names the hotkeys in its tooltips', () => {
            openFromGrid('plank');
            expect(document.getElementById('mwi-item-hop-prev').title).toContain('[');
            expect(document.getElementById('mwi-item-hop-next').title).toContain(']');
        });

        test('are absent on an item the grid never listed', () => {
            drawGrid();
            settle();
            drawItemPage('gem');
            settle();
            expect(document.getElementById('mwi-item-hop-prev')).toBeNull();
        });

        // The nav row is the game's own and may also carry another script's bar; an item
        // Toolasha put there must hold its size rather than get squeezed into wrapping.
        test('cannot shrink or wrap in the shared nav row', () => {
            openFromGrid('plank');
            const prev = document.getElementById('mwi-item-hop-prev');
            const next = document.getElementById('mwi-item-hop-next');
            expect(prev.style.flexShrink).toBe('0');
            expect(prev.style.whiteSpace).toBe('nowrap');
            expect(next.style.flexShrink).toBe('0');
            expect(next.style.whiteSpace).toBe('nowrap');
        });

        // On a phone-width marketplace our nowrap items overran the row and squeezed the game's own
        // buttons until their labels were cut off (measured in Firefox, Chromium and WebKit); the row
        // wraps instead. happy-dom does no layout, so this pins the declaration.
        test('lets the row wrap rather than squeeze the game buttons, and stops on cleanup', () => {
            // happy-dom cannot parse a relative `:has(> …)`; evaluate the installed rule the way a
            // browser would: the row wraps while it has a direct child that is one of ours.
            const rowWraps = (row) =>
                Boolean(document.getElementById(NAV_ROW_WRAP_STYLE_ID)) &&
                [...row.children].some((child) => OUR_NAV_ROW_ITEMS.some((sel) => child.matches(sel)));
            openFromGrid('plank');
            const row = document.getElementById('mwi-item-hop-prev').parentElement;
            expect(rowWraps(row)).toBe(true);
            // Nothing written onto the game's own row, so cleanup has nothing to undo
            expect(row.style.flexWrap).toBe('');

            itemHop.cleanup();
            expect(rowWraps(row)).toBe(false);
            expect(row.style.flexWrap).toBe('');
        });
    });

    describe('teardown', () => {
        test('removes the key listener and the buttons', () => {
            openFromGrid('plank');
            expect(document.getElementById('mwi-item-hop-next')).not.toBeNull();

            itemHop.cleanup();

            expect(document.getElementById('mwi-item-hop-next')).toBeNull();
            press(']');
            expect(mocks.navigate).not.toHaveBeenCalled();
        });
    });
});

describe('Market Item Hop watcher filtering', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        mocks.settingOn = true;
        itemHop.initialize();
    });

    afterEach(() => {
        itemHop.cleanup();
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    test('adds the buttons through the observer when the grid and then the item page are drawn', async () => {
        drawGrid();
        await flush();
        drawItemPage('sword');
        await flush();

        expect(document.getElementById('mwi-item-hop-next')).not.toBeNull();
        expect(document.getElementById('mwi-item-hop-prev')).not.toBeNull();
    });

    test('takes the buttons away again when the item page is replaced by the grid', async () => {
        drawGrid();
        await flush();
        drawItemPage('sword');
        await flush();
        drawGrid();
        await flush();

        expect(document.getElementById('mwi-item-hop-next')).toBeNull();
    });

    test('does not search the page for an unrelated mutation', async () => {
        drawGrid();
        await flush();
        const search = vi.spyOn(document, 'querySelector');

        document.body.appendChild(document.createElement('div')).innerHTML = '<span class="Chat_message__a">x</span>';
        await flush();

        expect(search).not.toHaveBeenCalled();
    });

    test('follows a filter changed while the grid is on screen', async () => {
        drawGrid();
        await flush();

        // What market-filter.js does to a tile it hides
        const sword = document.querySelectorAll('[class*="Item_itemContainer"]')[1];
        sword.style.display = 'none';
        sword.dataset.toolashaMarketFiltered = 'true';
        await flush();
        drawItemPage('plank');
        await flush();

        expect(document.getElementById('mwi-item-hop-next').textContent).toBe('▶ 1/2');
    });
});
