/* @vitest-environment happy-dom */
import { describe, test, expect, vi } from 'vitest';

const character = vi.hoisted(() => ({ gameMode: 'standard' }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getLastOrderBooks: vi.fn(() => null),
        getCurrentCharacterGameMode: () => character.gameMode,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: vi.fn(() => () => {}) } }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: vi.fn(() => true) } }));
// The panel is reached through the bundle bridge, never imported (a direct import
// shipped a second copy of it in the market bundle)
/** What the Risk of Ruin panel is currently offering; null means "no run to cost against" */
const bridge = vi.hoisted(() => ({ context: null }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    riskOfRuinUI: () => ({ getDepthCapContext: () => bridge.context }),
}));

const { calculateDepthCap, default: marketDepthCap } = await import('./market-depth-cap.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');

describe('order-book messages', () => {
    test('a burst of books is stashed at once and the widget repainted once, after the last', () => {
        vi.useFakeTimers();
        try {
            const container = document.createElement('div');
            container.className = 'MarketplacePanel_orderBooksContainer__abc';
            document.body.appendChild(container);
            const processed = vi.spyOn(marketDepthCap, 'processOrderBook').mockImplementation(() => {});

            marketDepthCap.setupWebSocketListener();
            const handler = dataManager.on.mock.calls.at(-1)[1];
            for (let i = 0; i < 20; i++) {
                handler({ marketItemOrderBooks: { itemHrid: `/items/item_${i}`, orderBooks: [{ bids: [] }] } });
            }

            expect(Object.keys(marketDepthCap.orderBooksCache)).toHaveLength(20);
            expect(processed).not.toHaveBeenCalled();

            vi.advanceTimersByTime(50);
            expect(processed).toHaveBeenCalledTimes(1);
            expect(processed).toHaveBeenCalledWith(container);

            processed.mockRestore();
            marketDepthCap.cleanupRegistry.cleanupAll();
            container.remove();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('calculateDepthCap', () => {
    test('an Iron Cow pays no market tax, so its break-even is the cost itself', () => {
        const bids = [
            { price: 1000, quantity: 3 },
            { price: 999, quantity: 5 },
        ];
        character.gameMode = 'ironcow';
        try {
            const result = calculateDepthCap({ bids, costPerAction: 1000, quantityPerAction: 1 });

            expect(result.thresholdPrice).toBe(1000);
            expect(result.cumulativeQuantity).toBe(3);
        } finally {
            character.gameMode = 'standard';
        }
    });

    test('sums quantity across bid levels that still clear the cost threshold', () => {
        // threshold = cost / ((1-tax) * qty) = 100 / (0.95 * 2) = ~52.63
        const bids = [
            { price: 100, quantity: 10 },
            { price: 60, quantity: 5 },
            { price: 40, quantity: 20 }, // below threshold, excluded
        ];

        const result = calculateDepthCap({ bids, costPerAction: 100, quantityPerAction: 2, marketTax: 0.05 });

        expect(result.cumulativeQuantity).toBe(15);
        expect(result.nstar).toBe(7); // floor(15 / 2)
        expect(result.hitBookEnd).toBe(false);
    });

    test('stops at the exact listing where price first drops below threshold', () => {
        // threshold = 45 / (0.95 * 1) ~= 47.37
        const bids = [
            { price: 50, quantity: 10 }, // clears threshold, included
            { price: 47, quantity: 100 }, // below threshold, excluded entirely
        ];

        const result = calculateDepthCap({ bids, costPerAction: 45, quantityPerAction: 1, marketTax: 0.05 });

        expect(result.cumulativeQuantity).toBe(10);
        expect(result.hitBookEnd).toBe(false);
    });

    test('flags hitBookEnd when every visible bid still clears cost', () => {
        const bids = [
            { price: 1000, quantity: 3 },
            { price: 900, quantity: 4 },
        ];

        const result = calculateDepthCap({ bids, costPerAction: 10, quantityPerAction: 1, marketTax: 0.05 });

        expect(result.hitBookEnd).toBe(true);
        expect(result.cumulativeQuantity).toBe(7);
    });

    test('returns a zero result when no bid clears the threshold', () => {
        const bids = [{ price: 10, quantity: 100 }];
        const result = calculateDepthCap({ bids, costPerAction: 1000, quantityPerAction: 1, marketTax: 0.05 });

        expect(result.nstar).toBe(0);
        expect(result.cumulativeQuantity).toBe(0);
        expect(result.hitBookEnd).toBe(false);
    });

    test('returns a zero result for missing/invalid inputs', () => {
        expect(calculateDepthCap({ bids: [], costPerAction: 100, quantityPerAction: 1 })).toEqual({
            nstar: 0,
            cumulativeQuantity: 0,
            thresholdPrice: null,
            hitBookEnd: false,
        });
        expect(
            calculateDepthCap({ bids: [{ price: 10, quantity: 1 }], costPerAction: 0, quantityPerAction: 1 })
        ).toEqual({ nstar: 0, cumulativeQuantity: 0, thresholdPrice: null, hitBookEnd: false });
        expect(
            calculateDepthCap({ bids: [{ price: 10, quantity: 1 }], costPerAction: 100, quantityPerAction: 0 })
        ).toEqual({ nstar: 0, cumulativeQuantity: 0, thresholdPrice: null, hitBookEnd: false });
    });

    test('counts each unit at floor(price x (1 - tax)), so a cheap bid clears less than the flat rate says', () => {
        // A unit listed at 6 pays 5, not 5.76: flat tax read 5.5 as cleared, the game pays 5
        const bids = [
            { price: 6, quantity: 10 },
            { price: 5, quantity: 10 },
        ];
        const result = calculateDepthCap({ bids, costPerAction: 5.5, quantityPerAction: 1, marketTax: 0.04 });

        expect(result.nstar).toBe(0);
        expect(result.cumulativeQuantity).toBe(0);
        expect(result.thresholdPrice).toBe(7); // floor(7 * 0.96) = 6 is the first price paying 5.5
    });

    test('a fractional expected output is costed on the floored per-unit proceeds', () => {
        // 3 units per action must return 16: each unit needs 6 net, so a bid at 6 (net 5) is out, 7 (net 6) is in
        const bids = [
            { price: 7, quantity: 4 },
            { price: 7, quantity: 5 },
            { price: 6, quantity: 50 },
        ];
        const result = calculateDepthCap({ bids, costPerAction: 16, quantityPerAction: 3, marketTax: 0.04 });

        expect(result.cumulativeQuantity).toBe(9);
        expect(result.nstar).toBe(3);
        expect(result.thresholdPrice).toBe(7);
        expect(result.hitBookEnd).toBe(false);
    });

    test('an expensive item still matches the flat rate', () => {
        const bids = [{ price: 1000, quantity: 10 }];
        const result = calculateDepthCap({ bids, costPerAction: 900, quantityPerAction: 1, marketTax: 0.04 });

        expect(result.thresholdPrice).toBe(938); // floor(938 * 0.96) = 900
        expect(result.nstar).toBe(10);
        expect(result.hitBookEnd).toBe(true);
    });

    test('defaults marketTax to the shared MARKET_TAX constant when omitted', () => {
        const bids = [{ price: 100, quantity: 10 }];
        const withDefault = calculateDepthCap({ bids, costPerAction: 100, quantityPerAction: 1 });
        const withExplicit = calculateDepthCap({
            bids,
            costPerAction: 100,
            quantityPerAction: 1,
            marketTax: MARKET_TAX,
        });

        expect(withDefault).toEqual(withExplicit);
    });
});

describe('the widget under the button belongs to the item on screen', () => {
    /**
     * @param {string} iconName - Sprite id the marketplace panel is showing
     * @returns {{buttons: HTMLElement, cleanup: Function}} The shared button row
     */
    const showItem = (iconName) => {
        document.querySelector('[class*="MarketplacePanel_currentItem"]').innerHTML =
            `<svg><use href="#${iconName}"></use></svg>`;
    };
    const panel = (iconName) => {
        document.body.textContent = '';
        const currentItem = document.createElement('div');
        currentItem.className = 'MarketplacePanel_currentItem__x';
        document.body.appendChild(currentItem);
        showItem(iconName);
        const books = document.createElement('div');
        books.className = 'MarketplacePanel_orderBooksContainer__z';
        const buttons = document.createElement('div');
        buttons.className = 'MarketplacePanel_newListingButtonsContainer__y';
        buttons.appendChild(document.createElement('button'));
        buttons.appendChild(document.createElement('button'));
        document.body.append(books, buttons);
        return {
            buttons,
            cleanup: () => {
                document.body.textContent = '';
                marketDepthCap.orderBooksCache = {};
                bridge.context = null;
            },
        };
    };

    test('the line sits in its own row under the buttons, clear of the icon, and one line at a time', () => {
        const { buttons, cleanup } = panel('cheese');
        try {
            const [sell, buy] = buttons.children;
            const result = { nstar: 0, cumulativeQuantity: 0, thresholdPrice: 500, hitBookEnd: false };
            marketDepthCap.renderDepthCap(buttons, result, 10);
            marketDepthCap.renderDepthCap(buttons, { ...result, nstar: 100 }, 1000);

            expect([...buttons.children]).toEqual([sell, buy]);
            const lines = document.querySelectorAll('.mwi-depth-cap');
            expect(lines).toHaveLength(1);
            expect(lines[0].previousElementSibling).toBe(buttons);
            expect(lines[0].style.maxWidth).toBe('45%');
            expect(lines[0].style.textAlign).toBe('left');
        } finally {
            cleanup();
        }
    });

    test('a row the game replaced or removed does not leave its line behind', () => {
        const { buttons, cleanup } = panel('cheese');
        try {
            const result = { nstar: 100, cumulativeQuantity: 100, thresholdPrice: 1, hitBookEnd: false };
            marketDepthCap.renderDepthCap(buttons, result, 1000);
            const replacement = buttons.cloneNode(true);
            buttons.replaceWith(replacement);
            bridge.context = null;
            marketDepthCap.processOrderBook();
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();

            marketDepthCap.renderDepthCap(replacement, result, 1000);
            replacement.remove();
            marketDepthCap.processOrderBook();
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            cleanup();
        }
    });

    test('switched on with the book already open: the figure is drawn from the data manager, with no new push', () => {
        vi.useFakeTimers();
        const { cleanup } = panel('cheese');
        try {
            bridge.context = { costPerAction: 100, items: [{ itemHrid: '/items/cheese', quantityPerAction: 1 }] };
            dataManager.getLastOrderBooks.mockReturnValue({
                marketItemOrderBooks: {
                    itemHrid: '/items/cheese',
                    orderBooks: [{ bids: [{ price: 1000, quantity: 900 }] }],
                },
            });
            marketDepthCap.initialize();
            vi.advanceTimersByTime(100);
            expect(document.querySelector('.mwi-depth-cap').textContent).toContain('900');
        } finally {
            dataManager.getLastOrderBooks.mockReturnValue(null);
            marketDepthCap.disable();
            cleanup();
            vi.useRealTimers();
        }
    });

    test('switched on with no push ever seen: nothing is drawn', () => {
        vi.useFakeTimers();
        const { cleanup } = panel('cheese');
        try {
            bridge.context = { costPerAction: 100, items: [{ itemHrid: '/items/cheese', quantityPerAction: 1 }] };
            marketDepthCap.initialize();
            vi.advanceTimersByTime(100);
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            marketDepthCap.disable();
            cleanup();
            vi.useRealTimers();
        }
    });

    test('moving to an item the run does not produce takes the last figure down', () => {
        const { cleanup } = panel('cheese');
        try {
            bridge.context = {
                costPerAction: 100,
                items: [{ itemHrid: '/items/cheese', quantityPerAction: 1 }],
            };
            marketDepthCap.orderBooksCache = {
                '/items/cheese': { data: { orderBooks: [{ bids: [{ price: 1000, quantity: 900 }] }] } },
                '/items/milk': { data: { orderBooks: [{ bids: [{ price: 50, quantity: 10 }] }] } },
            };
            marketDepthCap.processOrderBook();
            expect(document.querySelector('.mwi-depth-cap').textContent).toContain('900');

            // Milk is not one of the run's outputs, so there is nothing to say
            // about it — and the button row is the same element.
            showItem('milk');
            marketDepthCap.repaint();

            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            cleanup();
        }
    });

    test('an enhancement level with no resting bids clears rather than keeps the level below', () => {
        const { cleanup } = panel('cheese');
        try {
            bridge.context = {
                costPerAction: 100,
                items: [{ itemHrid: '/items/cheese', quantityPerAction: 1 }],
            };
            marketDepthCap.orderBooksCache = {
                '/items/cheese': {
                    data: { orderBooks: [{ bids: [{ price: 1000, quantity: 900 }] }, { bids: [] }] },
                },
            };
            marketDepthCap.processOrderBook();
            expect(document.querySelector('.mwi-depth-cap').textContent).toContain('900');

            document.querySelector('[class*="MarketplacePanel_currentItem"]').innerHTML =
                '<svg><use href="#cheese"></use></svg><div class="Item_enhancementLevel__a">+1</div>';
            marketDepthCap.repaint();

            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            cleanup();
        }
    });
    test('a +10 enhancing result only prices the +10 book, switching levels on the reused row', () => {
        const { cleanup } = panel('cheese');
        const showLevel = (level) => {
            document.querySelector('[class*="MarketplacePanel_currentItem"]').innerHTML =
                '<svg><use href="#cheese"></use></svg>' +
                (level ? `<div class="Item_enhancementLevel__a">+${level}</div>` : '');
            marketDepthCap.repaint();
        };
        try {
            bridge.context = {
                costPerAction: 1000,
                items: [{ itemHrid: '/items/cheese', enhancementLevel: 10, quantityPerAction: 1 }],
            };
            const book = (price, quantity) => ({ bids: [{ price, quantity }] });
            const levels = [];
            levels[0] = book(10, 100);
            levels[10] = book(2000, 7);
            levels[20] = book(10000, 99);
            marketDepthCap.orderBooksCache = { '/items/cheese': { data: { orderBooks: levels } } };

            showLevel(0);
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
            showLevel(10);
            expect(document.querySelector('.mwi-depth-cap').textContent).toContain('7');
            showLevel(20);
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
            showLevel(0);
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            cleanup();
        }
    });

    test('a +0 chest or transmute drop prices the +0 book and not an enhanced one', () => {
        const { cleanup } = panel('cheese');
        try {
            bridge.context = {
                costPerAction: 100,
                items: [{ itemHrid: '/items/cheese', enhancementLevel: 0, quantityPerAction: 1 }],
            };
            const levels = [{ bids: [{ price: 1000, quantity: 900 }] }];
            levels[5] = { bids: [{ price: 1000, quantity: 33 }] };
            marketDepthCap.orderBooksCache = { '/items/cheese': { data: { orderBooks: levels } } };
            marketDepthCap.processOrderBook();
            expect(document.querySelector('.mwi-depth-cap').textContent).toContain('900');

            document.querySelector('[class*="MarketplacePanel_currentItem"]').innerHTML =
                '<svg><use href="#cheese"></use></svg><div class="Item_enhancementLevel__a">+5</div>';
            marketDepthCap.repaint();
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            cleanup();
        }
    });

    test('a repaint after a character switch to a setting-off character draws nothing; setting on still draws', async () => {
        const { default: config } = await import('../../core/config.js');
        const { cleanup } = panel('cheese');
        try {
            const books = { '/items/cheese': { data: { orderBooks: [{ bids: [{ price: 1000, quantity: 900 }] }] } } };
            bridge.context = { costPerAction: 100, items: [{ itemHrid: '/items/cheese', quantityPerAction: 1 }] };

            // Character A has the widget on and has seen the book...
            marketDepthCap.initialize();
            marketDepthCap.orderBooksCache = { ...books };
            marketDepthCap.processOrderBook();
            expect(document.querySelector('.mwi-depth-cap')).not.toBeNull();

            // ...the switch tears it down, and B has the setting off
            marketDepthCap.disable();
            expect(marketDepthCap.orderBooksCache).toEqual({});
            config.getSetting.mockImplementation(() => false);
            marketDepthCap.initialize();
            marketDepthCap.orderBooksCache = { ...books }; // even with a book somehow retained
            marketDepthCap.repaint();
            expect(document.querySelector('.mwi-depth-cap')).toBeNull();

            config.getSetting.mockImplementation(() => true);
            marketDepthCap.repaint();
            expect(document.querySelector('.mwi-depth-cap')).not.toBeNull();
        } finally {
            config.getSetting.mockImplementation(() => true);
            marketDepthCap.disable();
            cleanup();
        }
    });

    test('charges a drop its costShare, not the whole action cost, when the context carries one', () => {
        const { cleanup } = panel('cheese');
        try {
            bridge.context = {
                costPerAction: 999999, // would fail every bid if it were used
                items: [{ itemHrid: '/items/cheese', quantityPerAction: 1, costShare: 50 }],
            };
            marketDepthCap.orderBooksCache = {
                '/items/cheese': { data: { orderBooks: [{ bids: [{ price: 1000, quantity: 10 }] }] } },
            };
            marketDepthCap.processOrderBook();

            expect(document.querySelector('.mwi-depth-cap').textContent).toContain('10');
            expect(document.querySelector('.mwi-depth-cap').textContent).not.toContain('not applicable');
        } finally {
            cleanup();
        }
    });

    test('says "not applicable" instead of nothing when the best bid is below break-even', () => {
        const { cleanup } = panel('cheese');
        try {
            bridge.context = {
                costPerAction: 100,
                items: [{ itemHrid: '/items/cheese', quantityPerAction: 1, costShare: 100000 }],
            };
            marketDepthCap.orderBooksCache = {
                '/items/cheese': { data: { orderBooks: [{ bids: [{ price: 1000, quantity: 10 }] }] } },
            };
            marketDepthCap.processOrderBook();

            const label = document.querySelector('.mwi-depth-cap');
            expect(label.textContent).toContain('not applicable');
            expect(label.textContent).toContain('1,000');
            expect(label.style.fontStyle).toBe('italic');
        } finally {
            cleanup();
        }
    });

    test('stays silent, with no false break-even claim, when the best bid clears cost but the book is too thin', () => {
        const { cleanup } = panel('cheese');
        try {
            bridge.context = {
                costPerAction: 100,
                items: [{ itemHrid: '/items/cheese', quantityPerAction: 5 }],
            };
            marketDepthCap.orderBooksCache = {
                '/items/cheese': { data: { orderBooks: [{ bids: [{ price: 1000, quantity: 2 }] }] } },
            };
            marketDepthCap.processOrderBook();

            expect(document.querySelector('.mwi-depth-cap')).toBeNull();
        } finally {
            cleanup();
        }
    });
});
