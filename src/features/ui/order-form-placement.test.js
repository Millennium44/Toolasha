/** @vitest-environment happy-dom
 *
 * Order forms open under the first row of the order book. The markup mirrors the game's nesting: the form's
 * modal is a child of the marketplace panel that holds the book. happy-dom has no layout, so every box is
 * stubbed; the form's box answers for the translate on it, as a real one does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/storage.js', () => ({ default: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } }));
const observed = vi.hoisted(() => ({}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, _className, callback) => {
            observed[name] = callback;
            return () => {};
        },
    },
}));

const { orderFormPlacement } = await import('./order-form-placement.js');
const { draggableModals } = await import('./draggable-modals.js');

let windowHeight;
let formHeight;
let box;
let content;

const rect = (top, height, left = 0, width = 1000) => ({
    top,
    height,
    bottom: top + height,
    left,
    width,
    right: left + width,
});

/** The height on screen: the form's own, or the cap on its scroller */
const shown = () => Math.min(formHeight, parseFloat(content.style.maxHeight) || Infinity);
/** The game centers the form, so its natural top follows its height */
const naturalTop = () => (windowHeight - shown()) / 2;
const translate = () => {
    const [, dx = 0, dy = 0] = /translate\((\S+)px, (\S+)px\)/.exec(box.style.transform) || [];
    return { dx: Number(dx), dy: Number(dy) };
};
const formTop = () => naturalTop() + translate().dy;

function drawMarket({ rowTop = 200, rowHeight = 30 } = {}) {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketListings__a">
            <div class="MarketplacePanel_orderBooksContainer__a">
                <div class="MarketplacePanel_orderBookTableContainer__a">
                    <table><thead><tr></tr></thead><tbody><tr id="row"></tr></tbody></table>
                </div>
            </div>
            <div class="Modal_modalContainer__a">
                <div class="Modal_modal__a" id="box">
                    <div class="Modal_modalContent__a" id="content">
                        <div class="MarketplacePanel_modalContent__a">
                            <div class="MarketplacePanel_header__a">Sell Listing</div>
                        </div>
                    </div>
                </div>
            </div>
        </div>`;
    const stub = (selector, value) => (document.querySelector(selector).getBoundingClientRect = () => value);
    stub('[class*="orderBooksContainer"]', rect(150, 900));
    stub('[class*="orderBookTableContainer"]', rect(150, 900));
    stub('thead tr', rect(160, 30));
    stub('#row', rect(rowTop, rowHeight));
    document.querySelector('[class*="Modal_modalContainer"]').getBoundingClientRect = () => rect(0, windowHeight);
    box = document.getElementById('box');
    content = document.getElementById('content');
    box.getBoundingClientRect = () => rect(formTop(), shown(), 350 + translate().dx, 300);
    content.getBoundingClientRect = box.getBoundingClientRect;
    Object.defineProperty(content, 'scrollHeight', { get: () => formHeight });
    Object.defineProperty(content, 'clientHeight', { get: () => shown() });
}

const moveRow = async (rowTop) => {
    document.querySelector('#row').getBoundingClientRect = () => rect(rowTop, 30);
    await resize();
};

const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const resize = async () => {
    window.dispatchEvent(new Event('resize'));
    await frame();
};
const open = async () => {
    orderFormPlacement.initialize();
    await frame();
};

beforeEach(() => {
    formHeight = 400;
    windowHeight = 800;
    window.innerHeight = windowHeight;
    window.innerWidth = 1000;
    // happy-dom's own would read as a keyboard over the taller windows drawn here
    vi.stubGlobal('visualViewport', null);
});

afterEach(() => {
    draggableModals.disable();
    orderFormPlacement.disable();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('where the form goes', () => {
    // name, window, row top, row height, form height, form top (null: the game's place), height cap
    it.each([
        ['tall window: whole under the row', 1010, 401, 36, 549, 441, '569px'],
        ['950: capped under the row', 950, 401, 36, 549, 441, '501px'],
        ['900: capped under the row', 900, 401, 36, 492, 441, '451px'],
        ['800: capped under the row', 800, 401, 36, 454, 441, '351px'],
        ['750: too little under the row, capped above it', 750, 401, 36, 454, 8, '389px'],
        ['phone: whole above the row', 924, 652, 35, 454, 8, '640px'],
        ['no room on either side', 600, 300, 36, 454, null, ''],
    ])('%s', async (_name, height, rowTop, rowHeight, form, top, cap) => {
        windowHeight = height;
        formHeight = form;
        drawMarket({ rowTop, rowHeight });
        await open();
        expect(content.style.maxHeight).toBe(cap);
        expect(formTop()).toBe(top ?? naturalTop());
    });

    it.each([
        ['a row in view', 200, 234],
        ['a row scrolled under the column headings', 170, 200],
    ])('%s', async (_name, rowTop, expected) => {
        drawMarket({ rowTop });
        await open();
        expect(formTop()).toBe(expected);
    });
});

describe('the post button row', () => {
    /** The game's row, last in the form; happy-dom has no layout, so its box is stubbed */
    const addButtonRow = (below = 0) => {
        const row = document.createElement('div');
        row.className = 'MarketplacePanel_postButtonContainer__a';
        row.innerHTML = '<button class="Button_button__a Button_success__a"></button>';
        row.getBoundingClientRect = () => rect(600, 32 + below);
        row.firstChild.getBoundingClientRect = () => rect(600, 32);
        document.querySelector('[class*="MarketplacePanel_modalContent"]').appendChild(row);
        return row;
    };

    // name, window, form height, keyboard's visible height, pixels under the button, expected bottom ('' = not pinned)
    it.each([
        ['capped: pinned', 800, 700, null, 0, '-6px'],
        ['a line under the button stays below the edge', 800, 700, null, 20, '-26px'],
        ['the whole form fits', 1010, 500, null, 0, ''],
        ['keyboard leaves too little room', 800, 700, 200, 0, ''],
    ])('%s', async (_name, height, form, visible, below, bottom) => {
        windowHeight = height;
        formHeight = form;
        if (visible)
            vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { height: visible, offsetTop: 0 }));
        drawMarket();
        const row = addButtonRow(below);
        content.style.paddingBottom = '6px';
        await open();
        expect(row.style.bottom).toBe(bottom);
        expect(row.style.position).toBe(bottom && 'sticky');

        orderFormPlacement.disable();
        expect(row.getAttribute('style')).toBeFalsy();
    });

    it('changes nothing in a capped form with no such row', async () => {
        formHeight = 700;
        drawMarket();
        await open();
        const form = document.querySelector('[class*="MarketplacePanel_modalContent"]');
        expect(form.querySelector('[style]')).toBeNull();
    });
});

describe('while the form is open', () => {
    it('places a form opened later, with Draggable Modals never on', async () => {
        orderFormPlacement.initialize();
        drawMarket();
        observed.OrderFormPlacement(document.querySelector('[class*="MarketplacePanel_modalContent"]'));
        await frame();
        expect(formTop()).toBe(234);
    });

    it('a form that grows past the room is capped, not moved', async () => {
        windowHeight = 900;
        drawMarket({ rowTop: 401, rowHeight: 36 });
        await open();
        formHeight = 700;
        await resize();
        expect(formTop()).toBe(441);
        expect(content.style.maxHeight).toBe('451px');
    });

    // The script's own lines arrive after the form opens. Phone: row near the bottom, window 924
    it.each([
        ['untouched and new: goes above once it no longer fits below', null, 0, 8],
        ['touched: stays', 'pointerdown', 0, 691],
        ['scrolled by wheel: stays', 'wheel', 0, 691],
        ['seconds later: still goes above', null, 2500, 8],
        ["a script's own press: goes above", 'script', 0, 8],
    ])('a form that fills late, %s', async (_name, event, wait, top) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        windowHeight = 924;
        formHeight = 200;
        drawMarket({ rowTop: 652, rowHeight: 35 });
        await open();
        expect(formTop()).toBe(691);
        if (event === 'script') {
            const made = Object.defineProperty(new Event('pointerdown', { bubbles: true }), 'isTrusted', {
                value: false,
            });
            box.dispatchEvent(made);
        } else if (event) box.dispatchEvent(new Event(event, { bubbles: true }));
        vi.advanceTimersByTime(wait);
        formHeight = 454;
        await resize();
        expect(formTop()).toBe(top);
    });

    // Seen on a 412x924 phone: a 600px form left at 162 to 762 over a top row at 723 to 761
    it.each([
        ['that comes into view by a scroll', 'scroll'],
        ['that moves while a script holds the quantity field', 'focus'],
    ])('a tall form ends above a row %s', async (_name, how) => {
        windowHeight = 924;
        formHeight = 600;
        drawMarket({ rowTop: how === 'focus' ? 200 : 723, rowHeight: 38 });
        const books = document.querySelector('[class*="orderBooksContainer"]');
        // For the scroll case the row starts cut off by the bottom of the book's box
        if (how === 'scroll') books.getBoundingClientRect = () => rect(150, 600);
        await open();
        if (how === 'scroll') {
            books.getBoundingClientRect = () => rect(150, 900);
            books.dispatchEvent(new Event('scroll'));
        } else {
            vi.stubGlobal('matchMedia', () => ({ matches: true }));
            const input = document.createElement('input');
            box.querySelector('[class*="MarketplacePanel_modalContent"]').appendChild(input);
            input.focus();
            document.querySelector('#row').getBoundingClientRect = () => rect(723, 38);
        }
        await frame();
        expect([formTop(), content.style.maxHeight]).toEqual([8, '711px']);
    });

    it('an on-screen keyboard caps the form to what it leaves in view, and the form goes back after', async () => {
        const view = Object.assign(new EventTarget(), { height: 924, offsetTop: 0, scale: 1 });
        vi.stubGlobal('visualViewport', view);
        windowHeight = 924;
        formHeight = 700;
        drawMarket();
        await open();
        box.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        for (const [height, top, cap] of [
            [500, 152, '340px'],
            [924, 234, '682px'],
        ]) {
            view.height = height;
            view.dispatchEvent(new Event('resize'));
            await frame();
            expect([formTop(), content.style.maxHeight]).toEqual([top, cap]);
        }
    });

    it('follows a row that moves late, until the player touches the form', async () => {
        drawMarket();
        await open();
        await moveRow(203);
        expect(formTop()).toBe(237);
        box.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await moveRow(260);
        expect(formTop()).toBe(237);
    });

    it("leaves a dragged form where it is, and keeps only the drag's sideways part", async () => {
        drawMarket();
        await open();
        draggableModals.offsets = {};
        await draggableModals.initialize();
        draggableModals.offsets = { 'Sell Listing': { dx: 10, dy: 7 } };
        await frame();
        expect(translate().dx).toBe(10);
        expect(formTop()).toBe(234);

        const bar = box.querySelector('.mwi-drag-bar');
        const at = (type, x, y) => new MouseEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true });
        bar.dispatchEvent(at('pointerdown', 100, 100));
        document.dispatchEvent(at('pointermove', 150, 180));
        document.dispatchEvent(at('pointerup', 150, 180));
        const dragged = box.style.transform;
        await resize();

        expect(box.style.transform).toBe(dragged);
        expect(draggableModals.offsets['Sell Listing']).toEqual({ dx: 60, dy: 7 });

        for (let press = 0; press < 2; press++) {
            bar.dispatchEvent(at('pointerdown', 150, 180));
            document.dispatchEvent(at('pointerup', 150, 180));
        }
        bar.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        expect(formTop()).toBe(234);
    });

    it("switching it off puts the form back in the game's place and stops following it", async () => {
        drawMarket();
        await open();
        orderFormPlacement.disable();
        await resize();
        expect(box.style.transform).toBe('');
        expect(content.getAttribute('style')).toBeFalsy();
        expect(orderFormPlacement.forms.size).toBe(0);
    });
});
