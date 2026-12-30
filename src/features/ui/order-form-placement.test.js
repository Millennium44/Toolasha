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

const { orderFormPlacement, placeOrderForm, ROW_GAP } = await import('./order-form-placement.js');
const { draggableModals } = await import('./draggable-modals.js');

const WINDOW = 800;
let formHeight;
let box;

const rect = (top, height, left = 0, width = 1000) => ({
    top,
    height,
    bottom: top + height,
    left,
    width,
    right: left + width,
});

/** The game centers the form, so its natural top follows its height */
const naturalTop = () => (WINDOW - formHeight) / 2;
const translate = () => {
    const [, dx = 0, dy = 0] = /translate\((\S+)px, (\S+)px\)/.exec(box.style.transform) || [];
    return { dx: Number(dx), dy: Number(dy) };
};
const formTop = () => naturalTop() + translate().dy;

function drawMarket({ rowTop = 200 } = {}) {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketListings__a">
            <div class="MarketplacePanel_orderBooksContainer__a">
                <div class="MarketplacePanel_orderBookTableContainer__a">
                    <table><thead><tr></tr></thead><tbody><tr id="row"></tr></tbody></table>
                </div>
            </div>
            <div class="Modal_modalContainer__a">
                <div class="Modal_modal__a" id="box">
                    <div class="Modal_modalContent__a">
                        <div class="MarketplacePanel_modalContent__a">
                            <div class="MarketplacePanel_header__a">Sell Listing</div>
                        </div>
                    </div>
                </div>
            </div>
        </div>`;
    const stub = (selector, value) => (document.querySelector(selector).getBoundingClientRect = () => value);
    stub('[class*="orderBooksContainer"]', rect(150, 600));
    stub('[class*="orderBookTableContainer"]', rect(150, 600));
    stub('thead tr', rect(160, 30));
    stub('#row', rect(rowTop, 30));
    stub('[class*="Modal_modalContainer"]', rect(0, WINDOW));
    box = document.getElementById('box');
    box.getBoundingClientRect = () => rect(formTop(), formHeight, 350 + translate().dx, 300);
}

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
    window.innerHeight = WINDOW;
    window.innerWidth = 1000;
});

afterEach(() => {
    draggableModals.disable();
    orderFormPlacement.disable();
    document.body.innerHTML = '';
});

describe('where the top edge goes', () => {
    const row = { top: 200, bottom: 230 };
    const area = { areaTop: 0, areaBottom: 800, naturalTop: 200, height: 400 };
    it.each([
        ['fits under the row', {}, 230 + ROW_GAP],
        ['does not fit, so as low as the whole form goes', { row: { top: 390, bottom: 420 } }, 400],
        ['no book, or its row scrolled away', { row: null }, null],
        ['short window that would not show the row any better', { height: 700, naturalTop: 50 }, null],
        ['form taller than the window', { height: 900, naturalTop: -50 }, null],
    ])('%s', (_name, change, expected) => {
        expect(placeOrderForm({ ...area, row, ...change })).toBe(expected);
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

describe('while the form is open', () => {
    it('places a form opened later, with Draggable Modals never on', async () => {
        orderFormPlacement.initialize();
        drawMarket();
        observed.OrderFormPlacement(document.querySelector('[class*="MarketplacePanel_modalContent"]'));
        await frame();
        expect(formTop()).toBe(234);
    });

    it('holds the edge when the form grows', async () => {
        drawMarket();
        await open();
        formHeight = 450;
        await resize();
        expect(formTop()).toBe(234);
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
        expect(orderFormPlacement.forms.size).toBe(0);
    });
});
