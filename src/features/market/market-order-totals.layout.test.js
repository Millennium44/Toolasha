/** @vitest-environment happy-dom */

/**
 * Where the order totals sit in the header. happy-dom lays nothing out, so every rectangle is stubbed
 * from a real desktop header: right header 250 wide, a 60 px avatar, a 4 px gap, rows of 19, 17 and 24 px.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ listings: [], observed: 0, unobserved: 0, onClass: new Map() }));

vi.mock('../../core/data-manager.js', () => ({
    default: { on: () => {}, off: () => {}, getMarketListings: () => game.listings },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, className, callback) => {
            game.onClass.set(className, callback);
            game.observed++;
            return () => game.unobserved++;
        },
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));

const { default: marketOrderTotals } = await import('./market-order-totals.js');

/** The stubbed header. `buffsRight` is measured from the right header's left edge (negative: outside it) */
let layout;
let observers;
let frames;

const LEFT = 1000;
const rect = (left, top, width, height) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
});

/** A block's size from its text: 7.3 px a character, 6.2 in the compact form */
function blockSize(el) {
    const compact = el.style.fontSize === '0.72em';
    const lines = [...el.children].map((line) => {
        let text = line.textContent.replace(/\s+/g, ' ').trim();
        if (compact) text = text.replace(':', '');
        return line.tagName === 'BUTTON' ? 16 : Math.round(text.length * (compact ? 6.2 : 7.3));
    });
    if (el.style.flexDirection === 'column') {
        return { width: Math.max(...lines), height: lines.length === 1 ? 16 : compact ? 37 : 43 };
    }
    const gap = compact ? 8 : 12;
    return { width: lines.reduce((sum, width) => sum + width, 0) + gap * (lines.length - 1), height: 17 };
}

function stubRect() {
    const infoRight = LEFT + 186;
    const has = (name) => this.className.includes?.(name);
    if (has('mwi-market-order-totals')) {
        const { width, height } = blockSize(this);
        if (this.style.position === 'absolute') return rect(0, 0, width, height);
        // In the flow of a right-aligned column, so its right edge is the column's
        return rect(infoRight - width, layout.blockTop, width, height);
    }
    if (has('Header_characterInfo')) return rect(LEFT + 250 - layout.width, 0, layout.width, 122);
    if (has('Header_info')) return rect(infoRight - layout.name, 0, layout.name, 68);
    if (has('Header_avatar')) return rect(LEFT + 190, 0, 60, 60);
    if (has('Header_name')) return rect(infoRight - layout.name, 0, layout.name, 19);
    if (has('Header_totalLevel')) return rect(infoRight - layout.lowRow, 23, layout.lowRow, 17);
    if (has('mwi-networth-header')) return rect(infoRight - layout.lowRow, 44, layout.lowRow, 24);
    if (this.id === 'toolasha-equipment-mismatch') return rect(LEFT + layout.pillRight - 100, 60, 100, 22);
    if (has('Header_communityBuffs')) return rect(LEFT + layout.buffsRight - 80, 30, 80, 32);
    return rect(0, 0, 0, 0);
}

const header = () => `
    <div class="Header_header__a">
        <div class="Header_leftHeader__a"><div class="Header_communityBuffs__a"></div></div>
        <div class="Header_rightHeader__a">
            <div class="Header_characterInfo__a">
                <div class="Header_info__a">
                    <div class="Header_name__a">Millennium44</div>
                    <div class="Header_totalLevel__a">Total Level: 2,000</div>
                    <div class="mwi-networth-header">Gold: 925.64M</div>
                </div>
                <div class="Header_avatar__a"></div>
            </div>
        </div>
    </div>`;

const orders = (buy, sell, unclaimed = 0) => [
    { isSell: false, coinsAvailable: buy, unclaimedCoinCount: unclaimed, status: '/market_listing_status/active' },
    {
        isSell: true,
        price: Math.ceil(sell / 0.98),
        orderQuantity: 1,
        filledQuantity: 0,
        status: '/market_listing_status/active',
    },
];

const block = () => document.querySelector('.mwi-market-order-totals');
const info = () => document.querySelector('[class*="Header_info"]');
const colons = () => [...block().querySelectorAll('.mwi-market-order-totals-colon')].map((el) => el.style.display);

async function show() {
    await marketOrderTotals.initialize();
}

beforeEach(() => {
    layout = { width: 250, name: 140, lowRow: 102, buffsRight: -4, blockTop: 84, pillRight: 0 };
    observers = [];
    frames = [];
    game.listings = orders(220_000_000, 367_600_000);
    game.observed = 0;
    game.unobserved = 0;
    document.body.innerHTML = header();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(stubRect);
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(callback) {
                this.callback = callback;
                this.targets = new Set();
                observers.push(this);
            }
            observe(target) {
                this.targets.add(target);
            }
            unobserve(target) {
                this.targets.delete(target);
            }
            disconnect() {
                this.targets.clear();
            }
        }
    );
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
});

afterEach(() => {
    marketOrderTotals.disable();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/** Report a size change and run the frame it asks for */
const resized = () => {
    observers.at(-1).callback();
    frames.splice(0).forEach((frame) => frame());
};

describe('market order totals - placement', () => {
    test('a short name leaves room beside the name: three lines, out of the flow, full size', async () => {
        layout.name = 90;
        await show();

        expect(block().style.position).toBe('absolute');
        expect(block().style.flexDirection).toBe('column');
        expect(block().style.top).toBe('0px');
        // Rows under the block reach 102 from the right edge of the column
        expect(block().style.right).toBe('108px');
        expect(block().style.fontSize).toBe('0.85em');
        expect(info().style.position).toBe('relative');
        // React's own children keep their order
        expect(block().previousElementSibling.className).toBe('mwi-networth-header');
    });

    test('a wider name reaches into the empty space past the community buffs when there is some', async () => {
        layout.buffsRight = -60;
        await show();
        expect(block().style.top).toBe('0px');
        expect(block().style.right).toBe('146px');
    });

    test('with no such space it sits low, beside Total Level and Gold', async () => {
        await show();
        expect(block().style.position).toBe('absolute');
        expect(block().style.top).toBe('23px');
        expect(block().style.right).toBe('108px');
        expect(block().style.fontSize).toBe('0.85em');
    });

    test('never overlaps the buffs: reaching stops at their right edge', async () => {
        // 186 - 140 - 6 - 73 = -33: one pixel short with the buffs ending at -38
        layout.buffsRight = -38;
        await show();
        expect(block().style.top).toBe('23px');
    });

    test('a wider figure uses the compact form without colons', async () => {
        // "BO: 999.9B" is 10 characters: 73 px full. A column row 108 wide leaves 78 - 6: compact only
        layout.lowRow = 108;
        game.listings = orders(999_900_000_000, 16_800_000);
        await show();

        expect(block().style.position).toBe('absolute');
        expect(block().style.fontSize).toBe('0.72em');
        expect(colons()).toEqual(['none', 'none', 'none']);
    });

    test('rows as wide as a long name leave nothing beside the column: under Gold, on one line', async () => {
        layout.name = 180;
        layout.lowRow = 180;
        game.listings = orders(2_000, 3_000);
        await show();

        expect(block().style.position).toBe('');
        expect(block().style.flexWrap).toBe('nowrap');
        expect(block().style.fontSize).toBe('0.85em');
        expect(info().style.position).toBe('');
    });

    test('very large figures in a header too narrow for one line wrap rather than cover the buffs', async () => {
        // The narrowest right header the game draws
        layout.width = 160;
        layout.buffsRight = 86;
        game.listings = orders(999_900_000_000, 999_900_000_000, 999_900_000_000);
        await show();
        expect(block().style.position).toBe('');
        expect(block().style.fontSize).toBe('0.72em');
        expect(block().style.flexWrap).toBe('wrap');
    });

    test('no orders: the marketplace button takes the same place and can be pressed', async () => {
        game.listings = [];
        document.body.insertAdjacentHTML(
            'beforeend',
            '<button class="NavigationBar_nav__3uuUl"><svg aria-label="navigationBar.marketplace"></svg></button>'
        );
        const pressed = vi.fn();
        document.querySelector('.NavigationBar_nav__3uuUl').addEventListener('click', pressed);
        await show();

        expect(block().style.position).toBe('absolute');
        expect(block().style.top).toBe('0px');
        block().querySelector('button').click();
        expect(pressed).toHaveBeenCalledTimes(1);
    });

    test('keeps the hover titles beside the column', async () => {
        await show();
        expect([...block().children].map((line) => line.title)).toEqual([
            'Buy Orders (coins locked in buy orders)',
            'Sell Orders (expected proceeds after tax)',
            'Unclaimed coins (waiting to be collected)',
        ]);
    });

    test('a change of size places it again, and each node is watched once', async () => {
        await show();
        expect(block().style.top).toBe('23px');
        layout.name = 90;
        resized();
        expect(block().style.top).toBe('0px');
        expect(observers).toHaveLength(1);
        expect(observers[0].targets.has(info())).toBe(true);
        expect(observers[0].targets.has(block())).toBe(false);
    });

    test('unchanged text is not rewritten or measured again', async () => {
        await show();
        const first = block().firstElementChild;
        Element.prototype.getBoundingClientRect.mockClear();
        marketOrderTotals.updateDisplay();
        expect(block().firstElementChild).toBe(first);
        // Only the phone rules' header-width reading
        expect(Element.prototype.getBoundingClientRect).toHaveBeenCalledTimes(1);
    });

    test('a redrawn header gets a new block and the old watch is dropped', async () => {
        await show();
        const [old] = observers;
        document.body.innerHTML = header();
        marketOrderTotals.injectDisplay(document.querySelector('[class*="Header_totalLevel"]'));

        expect(document.querySelectorAll('.mwi-market-order-totals')).toHaveLength(1);
        expect(block().style.position).toBe('absolute');
        expect(old.targets.size).toBe(0);
        expect(info().style.position).toBe('relative');
    });

    test('disable leaves nothing behind, and re-enable brings it back', async () => {
        await show();
        const column = info();
        marketOrderTotals.disable();

        expect(block()).toBeNull();
        expect(column.style.position).toBe('');
        expect(observers[0].targets.size).toBe(0);
        expect(game.unobserved).toBe(game.observed);
        expect(document.getElementById('mwi-market-mobile-layout')).toBeNull();

        await show();
        expect(block().style.position).toBe('absolute');
    });
});

describe('market order totals - the last resort and the left header', () => {
    test('one line runs into empty space past the right header rather than wrapping', async () => {
        layout.width = 160;
        layout.buffsRight = -40;
        layout.name = 180;
        layout.lowRow = 180;
        await show();

        expect(block().style.position).toBe('');
        expect(block().style.flexWrap).toBe('nowrap');
    });

    test('left-header content running under the right header is not covered beside the column', async () => {
        layout.name = 90;
        // 186 - 102 - 6 - 73 leaves the block starting 5 px in
        layout.buffsRight = 20;
        await show();

        expect(block().style.position).toBe('');
    });

    test('a window resize places once, on the next frame', async () => {
        await show();
        layout.name = 90;
        window.dispatchEvent(new Event('resize'));
        window.dispatchEvent(new Event('resize'));
        expect(block().style.top).toBe('23px');
        expect(frames).toHaveLength(1);
        frames.splice(0).forEach((frame) => frame());
        expect(block().style.top).toBe('0px');
    });
});

// A 1600 px window: a 212 px right header, the column 148 wide and the buffs ending 4 px before it
describe('market order totals - under the avatar', () => {
    beforeEach(() => {
        Object.assign(layout, { width: 212, name: 148, buffsRight: 34 });
        game.listings = orders(220_000_000, 367_000_000);
    });

    test('a column too narrow for one line lets it run under the avatar', async () => {
        await show();

        expect(block().style.position).toBe('');
        expect(block().style.flexWrap).toBe('nowrap');
        expect(block().style.fontSize).toBe('0.85em');
        expect(block().style.alignSelf).toBe('flex-end');
        expect(block().style.marginRight).toBe('-64px');
    });

    test('the compact line when the full one is too wide even there', async () => {
        game.listings = orders(220_000_000, 367_000_000, 1_200_000);
        await show();

        expect(block().style.fontSize).toBe('0.72em');
        expect(block().style.flexWrap).toBe('nowrap');
        expect(block().style.marginRight).toBe('-64px');
    });

    test('no reach while the avatar comes down past the top of the line', async () => {
        layout.blockTop = 50;
        await show();

        expect(block().style.marginRight).toBe('');
        expect(block().style.alignSelf).toBe('');
        expect(block().style.flexWrap).toBe('wrap');
    });

    test('moving back beside the column drops the reach', async () => {
        await show();
        Object.assign(layout, { width: 250, name: 90, buffsRight: -4 });
        resized();

        expect(block().style.position).toBe('absolute');
        expect(block().style.marginRight).toBe('');
        expect(block().style.alignSelf).toBe('');
    });
});

describe('market order totals - changes around it', () => {
    const run = () => frames.splice(0).forEach((frame) => frame());

    test.each(['Header_communityBuffs', 'QueuedActions_queuedActions', 'toolasha-equipment-mismatch-text'])(
        'something arriving (%s) places the block again',
        async (className) => {
            layout.buffsRight = -60;
            await show();
            expect(block().style.top).toBe('0px');

            layout.buffsRight = -4;
            game.onClass.get(className)();
            run();
            expect(block().style.top).toBe('23px');
        }
    );

    test('the not-equipped pill takes up the space it covers', async () => {
        layout.buffsRight = -60;
        await show();
        document
            .querySelector('[class*="Header_leftHeader"]')
            .insertAdjacentHTML(
                'beforeend',
                '<div id="toolasha-equipment-mismatch"><span class="toolasha-equipment-mismatch-text">x</span></div>'
            );
        layout.pillRight = -4;
        game.onClass.get('toolasha-equipment-mismatch-text')();
        run();

        expect(block().style.top).toBe('23px');
        expect(observers[0].targets.has(document.getElementById('toolasha-equipment-mismatch'))).toBe(true);
    });

    test('a node the game replaced is no longer watched', async () => {
        const buffs = () => document.querySelector('[class*="Header_communityBuffs"]');
        await show();
        const old = buffs();
        old.replaceWith(old.cloneNode(true));
        resized();

        expect(observers[0].targets.has(old)).toBe(false);
        expect(observers[0].targets.has(buffs())).toBe(true);
    });

    test('desktop to phone and back gives the game column its position back each time', async () => {
        const media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false });
        await show();
        expect(info().style.position).toBe('relative');

        media.mockReturnValue({ matches: true });
        window.dispatchEvent(new Event('resize'));
        run();
        expect(info().style.position).toBe('');
        expect(block().style.position).toBe('');

        media.mockReturnValue({ matches: false });
        window.dispatchEvent(new Event('resize'));
        run();
        expect(info().style.position).toBe('relative');
        expect(block().style.position).toBe('absolute');
    });
});

// The compact line for 220M, 367.6M and 0 is 153 wide; the column ends at 1186 and the buffs at 996
describe('market order totals - phone', () => {
    let media;
    const run = () => frames.splice(0).forEach((frame) => frame());
    const oneLine = () => block().hasAttribute('data-mwi-one-line');
    const buffsAt = (right) => {
        layout.buffsRight = right;
        game.onClass.get('Header_communityBuffs')();
        run();
    };

    /** Exactly the inline styles of the wrapping block phones had before the one-line form */
    const expectWrapping = () => {
        expect(oneLine()).toBe(false);
        expect(block().style.position).toBe('');
        expect(block().style.flexDirection).toBe('');
        expect(block().style.flexWrap).toBe('wrap');
        expect(block().style.gap).toBe('2px 12px');
        expect(block().style.fontSize).toBe('0.85em');
        expect(block().style.marginTop).toBe('4px');
        expect(block().style.width).toBe('');
        expect(block().style.maxWidth).toBe('');
        expect(colons()).not.toContain('none');
    };

    beforeEach(() => {
        media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true });
        // Read off a 412 px phone: the totals start at 56, level with the lower part of the buffs
        layout.blockTop = 56;
    });

    test('one compact line reaching left past the column, in flow and with no inline width left', async () => {
        await show();

        expect(oneLine()).toBe(true);
        expect(block().style.position).toBe('');
        expect(block().style.width).toBe('');
        expect(block().style.maxWidth).toBe('');
        expect(block().style.flexWrap).toBe('nowrap');
        expect(colons()).toEqual(['none', 'none', 'none']);
        // Wider than the 140 px column it starts from, and the game's column is left alone
        expect(block().getBoundingClientRect().width).toBeGreaterThan(layout.lowRow);
        expect(info().style.position).toBe('');
    });

    test('a line that would reach the buffs wraps as before, and returns when the room does', async () => {
        await show();
        // 186 - 153 - 6 = 27: the buffs may end 27 px into the right header and no further
        buffsAt(27);
        expect(oneLine()).toBe(true);
        buffsAt(28);
        expectWrapping();
        buffsAt(-4);
        expect(oneLine()).toBe(true);
    });

    test('something above the line, or touching its edge, is not in its way', async () => {
        // The buffs end at 62. In a fight on a real phone the Flee row overlaps the line's box by 0.2 px
        layout.blockTop = 60;
        layout.buffsRight = 120;
        await show();
        expect(oneLine()).toBe(true);

        layout.blockTop = 59;
        buffsAt(120);
        expectWrapping();
    });

    test('large figures wrap', async () => {
        layout.buffsRight = 30;
        game.listings = orders(999_900_000_000, 999_900_000_000, 999_900_000_000);
        await show();

        expectWrapping();
    });

    test('the not-equipped warning takes the room', async () => {
        await show();
        document
            .querySelector('[class*="Header_leftHeader"]')
            .insertAdjacentHTML(
                'beforeend',
                '<div id="toolasha-equipment-mismatch"><span class="toolasha-equipment-mismatch-text">x</span></div>'
            );
        layout.pillRight = 60;
        game.onClass.get('toolasha-equipment-mismatch-text')();
        run();

        expectWrapping();
    });

    test('something beside the column inside the character box is not covered', async () => {
        document.querySelector('[class*="Header_info"]').insertAdjacentHTML('beforebegin', '<div class="x"></div>');
        const stub = Element.prototype.getBoundingClientRect.getMockImplementation();
        Element.prototype.getBoundingClientRect.mockImplementation(function () {
            return this.className === 'x' ? rect(LEFT, 0, 100, 60) : stub.call(this);
        });
        await show();

        expectWrapping();
    });

    test('no orders: the button looks as before', async () => {
        game.listings = [];
        await show();

        expect(oneLine()).toBe(false);
        expect(block().style.flexWrap).toBe('wrap');
        expect(block().style.width).toBe('100%');
        expect(block().style.justifyContent).toBe('flex-end');
    });

    test('desktop to phone and back leaves nothing of the other mode', async () => {
        layout.name = 90;
        media.mockReturnValue({ matches: false });
        await show();
        expect(block().style.position).toBe('absolute');

        media.mockReturnValue({ matches: true });
        window.dispatchEvent(new Event('resize'));
        run();
        expect(oneLine()).toBe(true);
        for (const property of ['position', 'top', 'right', 'width', 'maxWidth', 'lineHeight']) {
            expect(block().style[property]).toBe('');
        }
        expect(info().style.position).toBe('');

        media.mockReturnValue({ matches: false });
        window.dispatchEvent(new Event('resize'));
        run();
        expect(oneLine()).toBe(false);
        expect(block().style.position).toBe('absolute');
        expect(block().style.maxWidth).toBe('');
        expect(colons()).toEqual(['', '', '']);
    });

    test('disable clears the line, the rules and the header', async () => {
        await show();
        const column = info();
        marketOrderTotals.disable();

        expect(block()).toBeNull();
        expect(document.querySelector('[data-mwi-one-line]')).toBeNull();
        expect(column.getAttribute('style')).toBeNull();
        expect(document.getElementById('mwi-market-mobile-layout')).toBeNull();
    });
});

describe('market order totals - no game header around it', () => {
    test('wraps within its column as before', () => {
        document.body.innerHTML = '<div class="Header_totalLevel__x">Total level 1</div>';
        marketOrderTotals.injectDisplay(document.querySelector('[class*="Header_totalLevel"]'));

        expect(block().style.flexWrap).toBe('wrap');
        expect(block().style.whiteSpace).toBe('nowrap');
        expect(block().style.gap).toBe('2px 12px');
    });
});
