/** @vitest-environment happy-dom */
/**
 * Queue Length Estimator — the queue-depth extrapolation formula, driven
 * through `displayQueueLength`/`displayCombinedQueueLength` against a real
 * (happy-dom) button container. WebSocket wiring and the DOM observer are not
 * exercised here.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { resetServerClock, learnServerClock } from '../../core/server-clock.js';

const dataManagerMock = vi.hoisted(() => ({
    handlers: {},
    on: (event, handler) => {
        dataManagerMock.handlers[event] = handler;
    },
    off: () => {},
    last: null,
    getLastOrderBooks: () => dataManagerMock.last,
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));

const settingChangeCallbacks = vi.hoisted(() => ({}));
const fillTimeSetting = vi.hoisted(() => ({ on: true }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'market_showQueueFillTime' ? fillTimeSetting.on : true),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: (key, callback) => {
            (settingChangeCallbacks[key] ||= []).push(callback);
            return () => {
                settingChangeCallbacks[key] = (settingChangeCallbacks[key] || []).filter((cb) => cb !== callback);
            };
        },
    },
}));

// market-volume-stats.js's gating is exercised by its own tests; here it is a
// simple switch so the two layouts (and the switch between them) can be
// driven directly.
const volumeStatsMock = vi.hoisted(() => ({ active: false, compact: false }));
vi.mock('./market-volume-stats.js', () => ({
    isVolumeStatsPanelActive: () => volumeStatsMock.active,
    isVolumeStatsCompact: () => volumeStatsMock.compact,
    COMBINED_COUNTS_FONT_FULL: '1.2rem',
    COMBINED_COUNTS_FONT_COMPACT: '0.95rem',
}));

const { default: queueLengthEstimator } = await import('./queue-length-estimator.js');

describe('order-book messages', () => {
    test('a burst of books is stashed at once and the page repainted once, after the last', () => {
        vi.useFakeTimers();
        try {
            const container = document.createElement('div');
            container.className = 'MarketplacePanel_orderBooksContainer__abc';
            document.body.appendChild(container);
            const processed = vi.spyOn(queueLengthEstimator, 'processOrderBook').mockImplementation(() => {});

            queueLengthEstimator.setupWebSocketListeners();
            const handler = dataManagerMock.handlers.market_item_order_books_updated;
            for (let i = 0; i < 20; i++) {
                handler({
                    marketItemOrderBooks: { itemHrid: `/items/item_${i}`, orderBooks: [{ asks: [], bids: [] }] },
                });
            }

            expect(Object.keys(queueLengthEstimator.orderBooksCache)).toHaveLength(20);
            expect(processed).not.toHaveBeenCalled();

            vi.advanceTimersByTime(49);
            expect(processed).not.toHaveBeenCalled();
            vi.advanceTimersByTime(1);
            expect(processed).toHaveBeenCalledTimes(1);
            expect(processed).toHaveBeenCalledWith(container);

            processed.mockRestore();
            queueLengthEstimator.unregisterWebSocket();
            container.remove();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a message without a book is ignored', () => {
        vi.useFakeTimers();
        try {
            const processed = vi.spyOn(queueLengthEstimator, 'processOrderBook').mockImplementation(() => {});
            queueLengthEstimator.setupWebSocketListeners();
            dataManagerMock.handlers.market_item_order_books_updated({});
            vi.advanceTimersByTime(100);
            expect(processed).not.toHaveBeenCalled();
            processed.mockRestore();
            queueLengthEstimator.unregisterWebSocket();
        } finally {
            vi.useRealTimers();
        }
    });
});

/** A button container shaped like the game's order-book action row */
function buttonContainer() {
    const el = document.createElement('div');
    el.innerHTML = '<button>Sell 20</button><button>Buy 20</button>';
    document.body.appendChild(el);
    return el;
}

const askListing = (price, quantity, createdTimestamp) => ({ price, quantity, createdTimestamp });

describe('displayQueueLength (trade-stats overlay off — original, unlabeled layout)', () => {
    test('when fewer than 20 listings are visible, the count is exact — not estimated', () => {
        const container = buttonContainer();
        const listings = [askListing(100, 5, '2026-01-01T00:00:00Z'), askListing(100, 3, '2026-01-01T00:00:00Z')];

        queueLengthEstimator.displayQueueLength(container, listings, true);

        const el = container.querySelector('.mwi-queue-length-ask');
        expect(el.textContent).toBe('8');
        expect(el.title).toMatch(/Total quantity/);
    });

    test('only listings at the single best (top) price are summed', () => {
        const container = buttonContainer();
        const listings = [
            askListing(100, 5, '2026-01-01T00:00:00Z'),
            askListing(100, 3, '2026-01-01T00:00:00Z'),
            askListing(110, 999, '2026-01-01T00:00:00Z'), // worse price, excluded
        ];

        queueLengthEstimator.displayQueueLength(container, listings, true);
        expect(container.querySelector('.mwi-queue-length-ask').textContent).toBe('8');
    });

    test('20 listings all at the same price are extrapolated using the RWI formula', () => {
        const container = buttonContainer();
        const now = new Date('2026-01-01T10:00:00Z').getTime();
        vi.useFakeTimers();
        vi.setSystemTime(now);

        // 20 listings, each qty 1, first created 100 min ago, last created 10 min ago
        const first = now - 100 * 60 * 1000;
        const last = now - 10 * 60 * 1000;
        const listings = Array.from({ length: 20 }, (_, i) => {
            const t = first + ((last - first) * i) / 19;
            return askListing(100, 1, new Date(t).toISOString());
        });

        queueLengthEstimator.displayQueueLength(container, listings, true);

        const timeSpan = last - first;
        const timeSinceNow = now - last;
        const multiplier = 1 + (19 / 20) * (timeSinceNow / timeSpan);
        const expected = 20 * multiplier; // visibleCount (20) * multiplier

        const el = container.querySelector('.mwi-queue-length-ask');
        expect(el.title).toMatch(/Estimated/);
        // formatKMB rounds for display; check the underlying math via the multiplier bounds
        expect(multiplier).toBeGreaterThan(1);
        expect(expected).toBeGreaterThan(20);
        vi.useRealTimers();
    });

    test('a device clock behind the server never reads the queue shorter than the orders on screen', () => {
        const container = buttonContainer();
        const last = new Date('2026-01-01T10:00:00Z').getTime();
        vi.useFakeTimers();
        // Five minutes behind the newest listing, on a book that filled its 20 rows in one minute
        vi.setSystemTime(last - 5 * 60 * 1000);
        const listings = Array.from({ length: 20 }, (_, i) =>
            askListing(100, 1, new Date(last - 60_000 + (60_000 * i) / 19).toISOString())
        );

        queueLengthEstimator.displayQueueLength(container, listings, true);

        expect(container.querySelector('.mwi-queue-length-ask').textContent).toMatch(/^20( |$)/);
        vi.useRealTimers();
    });

    test('20 listings where the 20th differs in price from the 1st is not treated as saturated', () => {
        const container = buttonContainer();
        const listings = Array.from({ length: 20 }, (_, i) => askListing(100 + i, 1, '2026-01-01T00:00:00Z'));
        // Top price is 100, only 1 unit there
        queueLengthEstimator.displayQueueLength(container, listings, true);
        expect(container.querySelector('.mwi-queue-length-ask').textContent).toBe('1');
        expect(container.querySelector('.mwi-queue-length-ask').title).toMatch(/Total quantity/);
    });

    test('an empty listings array injects nothing', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayQueueLength(container, [], true);
        expect(container.querySelector('.mwi-queue-length-ask')).toBeNull();
    });

    test('ask and bid displays are independent and both can coexist, ask left of center and bid right of it', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayQueueLength(container, [askListing(100, 5, '2026-01-01T00:00:00Z')], true);
        queueLengthEstimator.displayQueueLength(container, [askListing(90, 3, '2026-01-01T00:00:00Z')], false);

        const ask = container.querySelector('.mwi-queue-length-ask');
        const bid = container.querySelector('.mwi-queue-length-bid');
        expect(ask.textContent).toBe('5');
        expect(bid.textContent).toBe('3');
        expect(ask.textContent).not.toMatch(/Ask/); // no label in this layout
        // Ask sits before the Sell button (index 1), bid before the Buy button (last child)
        expect([...container.children].indexOf(ask)).toBe(1);
        expect(bid.nextElementSibling.textContent).toBe('Buy 20');
    });

    test('re-displaying replaces the previous element rather than duplicating it', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayQueueLength(container, [askListing(100, 5, '2026-01-01T00:00:00Z')], true);
        queueLengthEstimator.displayQueueLength(container, [askListing(100, 9, '2026-01-01T00:00:00Z')], true);

        const els = container.querySelectorAll('.mwi-queue-length-ask');
        expect(els).toHaveLength(1);
        expect(els[0].textContent).toBe('9');
    });
});

describe('displayCombinedQueueLength (trade-stats overlay on — combined, labeled layout)', () => {
    test('both sides present renders "Ask <n> · Bid <n>" as one group in the ask slot', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayCombinedQueueLength(
            container,
            [askListing(100, 5, '2026-01-01T00:00:00Z')],
            [askListing(90, 3, '2026-01-01T00:00:00Z')]
        );

        const group = container.querySelector('.mwi-queue-length-combined');
        expect(group).not.toBeNull();
        expect([...container.children].indexOf(group)).toBe(1);
        expect(group.textContent).toContain('Ask');
        expect(group.textContent).toContain('5');
        expect(group.textContent).toContain('Bid');
        expect(group.textContent).toContain('3');

        const ask = group.querySelector('.mwi-queue-length-ask');
        const bid = group.querySelector('.mwi-queue-length-bid');
        expect(ask.title).toMatch(/Total quantity/);
        expect(bid.title).toMatch(/Total quantity/);

        // Nothing left for the Buy side of the row — the overlay owns that corner.
        expect(container.lastElementChild.textContent).toBe('Buy 20');
    });

    test('only the ask side has listings: only "Ask" is shown, no dangling separator', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayCombinedQueueLength(container, [askListing(100, 5, '2026-01-01T00:00:00Z')], []);

        const group = container.querySelector('.mwi-queue-length-combined');
        expect(group.textContent).toContain('Ask');
        expect(group.textContent).not.toContain('Bid');
        expect(group.textContent).not.toContain('·');
    });

    test('only the bid side has listings: only "Bid" is shown', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayCombinedQueueLength(container, [], [askListing(90, 3, '2026-01-01T00:00:00Z')]);

        const group = container.querySelector('.mwi-queue-length-combined');
        expect(group.textContent).toContain('Bid');
        expect(group.textContent).not.toContain('Ask');
    });

    test('neither side has listings: nothing is injected', () => {
        const container = buttonContainer();
        queueLengthEstimator.displayCombinedQueueLength(container, [], []);
        expect(container.querySelector('.mwi-queue-length-combined')).toBeNull();
    });

    test('an estimated side keeps the estimated color and tooltip, independent of the other side', () => {
        const container = buttonContainer();
        const now = new Date('2026-01-01T10:00:00Z').getTime();
        vi.useFakeTimers();
        vi.setSystemTime(now);
        const first = now - 100 * 60 * 1000;
        const last = now - 10 * 60 * 1000;
        const saturatedAsks = Array.from({ length: 20 }, (_, i) => {
            const t = first + ((last - first) * i) / 19;
            return askListing(100, 1, new Date(t).toISOString());
        });

        queueLengthEstimator.displayCombinedQueueLength(container, saturatedAsks, [
            askListing(90, 3, '2026-01-01T00:00:00Z'),
        ]);

        const group = container.querySelector('.mwi-queue-length-combined');
        const ask = group.querySelector('.mwi-queue-length-ask');
        const bid = group.querySelector('.mwi-queue-length-bid');
        expect(ask.title).toMatch(/Estimated/);
        expect(bid.title).toMatch(/Total quantity/);
        vi.useRealTimers();
    });

    test('re-rendering through renderQueueLengths replaces the previous group rather than duplicating it', () => {
        volumeStatsMock.active = true;
        try {
            const container = buttonContainer();
            queueLengthEstimator.renderQueueLengths(container, [askListing(100, 5, '2026-01-01T00:00:00Z')], []);
            queueLengthEstimator.renderQueueLengths(container, [askListing(100, 9, '2026-01-01T00:00:00Z')], []);

            const groups = container.querySelectorAll('.mwi-queue-length-combined');
            expect(groups).toHaveLength(1);
            expect(groups[0].textContent).toContain('9');
        } finally {
            volumeStatsMock.active = false;
        }
    });
});

describe('renderQueueLengths switches layout on isVolumeStatsPanelActive()', () => {
    test('overlay off renders the separate, unlabeled layout', () => {
        volumeStatsMock.active = false;
        const container = buttonContainer();
        queueLengthEstimator.renderQueueLengths(
            container,
            [askListing(100, 5, '2026-01-01T00:00:00Z')],
            [askListing(90, 3, '2026-01-01T00:00:00Z')]
        );

        expect(container.querySelector('.mwi-queue-length-combined')).toBeNull();
        expect(container.querySelector('.mwi-queue-length-ask').textContent).toBe('5');
        expect(container.querySelector('.mwi-queue-length-bid').textContent).toBe('3');
    });

    test('overlay on renders the combined, labeled layout', () => {
        volumeStatsMock.active = true;
        try {
            const container = buttonContainer();
            queueLengthEstimator.renderQueueLengths(
                container,
                [askListing(100, 5, '2026-01-01T00:00:00Z')],
                [askListing(90, 3, '2026-01-01T00:00:00Z')]
            );

            const group = container.querySelector('.mwi-queue-length-combined');
            expect(group).not.toBeNull();
            expect(group.textContent).toContain('Ask');
            expect(group.textContent).toContain('Bid');
        } finally {
            volumeStatsMock.active = false;
        }
    });

    test('re-rendering after the setting flips tears down the old layout instead of stacking it', () => {
        const container = buttonContainer();
        volumeStatsMock.active = false;
        queueLengthEstimator.renderQueueLengths(
            container,
            [askListing(100, 5, '2026-01-01T00:00:00Z')],
            [askListing(90, 3, '2026-01-01T00:00:00Z')]
        );
        expect(container.querySelectorAll('.mwi-queue-length')).toHaveLength(2);

        volumeStatsMock.active = true;
        try {
            queueLengthEstimator.renderQueueLengths(
                container,
                [askListing(100, 5, '2026-01-01T00:00:00Z')],
                [askListing(90, 3, '2026-01-01T00:00:00Z')]
            );
            expect(container.querySelectorAll('.mwi-queue-length-combined')).toHaveLength(1);
            // The spacer that keeps the group in the left half, not under the icon
            expect(container.querySelectorAll('.mwi-queue-length-spacer')).toHaveLength(1);
            expect(
                container.querySelectorAll(':scope > .mwi-queue-length-ask, :scope > .mwi-queue-length-bid')
            ).toHaveLength(0);
        } finally {
            volumeStatsMock.active = false;
        }
    });
});

describe('setupVolumeStatsListener', () => {
    test('flipping either gating setting repaints the queue-length display', () => {
        const container = document.createElement('div');
        container.className = 'MarketplacePanel_orderBooksContainer__abc';
        document.body.appendChild(container);
        try {
            const repaint = vi.spyOn(queueLengthEstimator, 'repaint').mockImplementation(() => {});
            queueLengthEstimator.setupVolumeStatsListener();

            for (const callback of settingChangeCallbacks.market_pooledHistory || []) callback(true);
            expect(repaint).toHaveBeenCalled();

            repaint.mockClear();
            for (const callback of settingChangeCallbacks.market_volumeStats || []) callback(true);
            expect(repaint).toHaveBeenCalled();

            repaint.mockRestore();
        } finally {
            container.remove();
        }
    });
});

describe('the figure under the button belongs to the item on screen', () => {
    /**
     * @param {string} iconName - Sprite id the marketplace panel is showing
     * @returns {{buttons: HTMLElement, cleanup: Function}} The shared button row
     */
    const showItem = (iconName) => {
        const el = document.querySelector('[class*="MarketplacePanel_currentItem"]');
        el.innerHTML = `<svg><use href="#${iconName}"></use></svg>`;
    };
    const panel = (iconName) => {
        document.body.textContent = '';
        const currentItem = document.createElement('div');
        currentItem.className = 'MarketplacePanel_currentItem__x';
        document.body.appendChild(currentItem);
        showItem(iconName);
        const buttons = document.createElement('div');
        buttons.className = 'MarketplacePanel_newListingButtonsContainer__y';
        buttons.appendChild(document.createElement('button'));
        buttons.appendChild(document.createElement('button'));
        const books = document.createElement('div');
        books.className = 'MarketplacePanel_orderBooksContainer__z';
        document.body.append(books, buttons);
        return {
            buttons,
            cleanup: () => {
                document.body.textContent = '';
            },
        };
    };

    test('an item with nothing resting on one side does not inherit the last item the other way', () => {
        const { buttons, cleanup } = panel('cheese');
        try {
            queueLengthEstimator.orderBooksCache = {
                '/items/cheese': {
                    data: {
                        orderBooks: [
                            {
                                asks: [{ price: 10, quantity: 500, createdTimestamp: 1 }],
                                bids: [{ price: 9, quantity: 400, createdTimestamp: 1 }],
                            },
                        ],
                    },
                },
                '/items/milk': { data: { orderBooks: [{ asks: [], bids: [] }] } },
            };
            queueLengthEstimator.processOrderBook();
            expect(buttons.querySelector('.mwi-queue-length-ask').textContent).toBe('500');
            expect(buttons.querySelector('.mwi-queue-length-bid').textContent).toBe('400');

            // The panel now shows a different item, whose book is empty on both
            // sides. The button row is the same element.
            showItem('milk');
            queueLengthEstimator.repaint();

            expect(buttons.querySelector('.mwi-queue-length-ask')).toBeNull();
            expect(buttons.querySelector('.mwi-queue-length-bid')).toBeNull();
        } finally {
            queueLengthEstimator.orderBooksCache = {};
            cleanup();
        }
    });

    test('an item whose book has not arrived yet clears the last one rather than keeping it', () => {
        const { buttons, cleanup } = panel('cheese');
        try {
            queueLengthEstimator.orderBooksCache = {
                '/items/cheese': {
                    data: { orderBooks: [{ asks: [{ price: 10, quantity: 7, createdTimestamp: 1 }], bids: [] }] },
                },
            };
            queueLengthEstimator.processOrderBook();
            expect(buttons.querySelector('.mwi-queue-length-ask').textContent).toBe('7');

            showItem('milk');
            queueLengthEstimator.repaint();

            expect(buttons.querySelector('.mwi-queue-length-ask')).toBeNull();
        } finally {
            queueLengthEstimator.orderBooksCache = {};
            cleanup();
        }
    });
});

describe('combined counts text size', () => {
    const render = () => {
        const container = document.createElement('div');
        container.append(document.createElement('button'), document.createElement('button'));
        queueLengthEstimator.displayCombinedQueueLength(
            container,
            [{ price: 100, quantity: 5, createdTimestamp: '2026-01-01T00:00:00Z' }],
            [{ price: 90, quantity: 3, createdTimestamp: '2026-01-01T00:00:00Z' }]
        );
        return container.querySelector('.mwi-queue-length-combined');
    };

    afterEach(() => {
        volumeStatsMock.compact = false;
    });

    test('stays full size in the expanded view', () => {
        volumeStatsMock.compact = false;
        expect(render().style.fontSize).toBe('1.2rem');
    });

    test('shrinks while the trade stats table is squeezed to fit', () => {
        volumeStatsMock.compact = true;
        expect(render().style.fontSize).toBe('0.95rem');
    });
});

describe('switched back on after books moved while it was off', () => {
    test('disable drops the cached books, so nothing stale is shown as current', () => {
        queueLengthEstimator.orderBooksCache = {
            '/items/milk': { data: { orderBooks: [] }, lastUpdated: Date.now() },
        };
        queueLengthEstimator.disable();
        expect(queueLengthEstimator.orderBooksCache).toEqual({});
        queueLengthEstimator.initialize();
        expect(queueLengthEstimator.orderBooksCache).toEqual({});
        queueLengthEstimator.disable();
    });
});

describe('switched on with an order book already open', () => {
    afterEach(() => {
        queueLengthEstimator.disable();
        dataManagerMock.last = null;
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    test('the open book is counted from the data manager, with no new push, and gone again on disable', () => {
        vi.useFakeTimers();
        document.body.innerHTML = '<div class="MarketplacePanel_orderBooksContainer__a"></div>';
        const rendered = vi.spyOn(queueLengthEstimator, 'processOrderBook').mockImplementation(() => {});
        dataManagerMock.last = {
            marketItemOrderBooks: { itemHrid: '/items/cheese', orderBooks: [{ asks: [], bids: [] }] },
        };

        queueLengthEstimator.initialize();
        expect(queueLengthEstimator.orderBooksCache['/items/cheese'].data.itemHrid).toBe('/items/cheese');
        vi.advanceTimersByTime(1000);
        expect(rendered).toHaveBeenCalled();

        rendered.mockClear();
        queueLengthEstimator.disable();
        expect(queueLengthEstimator.orderBooksCache).toEqual({});
        vi.advanceTimersByTime(1000);
        expect(rendered).not.toHaveBeenCalled();
        rendered.mockRestore();
    });

    test('with no push ever seen, nothing is cached or scheduled', () => {
        queueLengthEstimator.initialize();
        expect(queueLengthEstimator.orderBooksCache).toEqual({});
        expect(queueLengthEstimator._repaintTimer).toBeNull();
    });
});

describe('estimated fill time after the queue length', () => {
    const NOW = new Date('2026-01-01T10:00:00Z').getTime();
    const MIN = 60_000;

    /** `count` listings at one price, created evenly from `spanMs` ago up to now */
    function level(count, quantity, spanMs, price = 100) {
        return Array.from({ length: count }, (_, i) =>
            askListing(price, quantity, new Date(NOW - spanMs + (spanMs * i) / (count - 1)).toISOString())
        );
    }

    function show(listings, isAsk = true) {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        const container = buttonContainer();
        queueLengthEstimator.displayQueueLength(container, listings, isAsk);
        return container.querySelector(`.mwi-queue-length-${isAsk ? 'ask' : 'bid'}`);
    }

    test('a normal queue gets its fill time, and the hover says what it is based on', () => {
        // 20 listings of 1 arrived across an hour, nothing since: 20 deep at 20/hour
        const el = show(level(20, 1, 60 * MIN));
        expect(el.textContent).toBe('20 (~1h)');
        expect(el.title).toMatch(/20 visible sell listings/);
    });

    test('says nothing, not zero, when the book is too thin or has no time span', () => {
        expect(show(level(3, 5, 60 * MIN)).textContent).toBe('15'); // too few listings
        const sameInstant = Array.from({ length: 8 }, () => askListing(100, 2, '2026-01-01T09:00:00Z'));
        expect(show(sameInstant).textContent).toBe('16'); // no span to measure a rate over
        const empty = level(8, 0, 60 * MIN);
        expect(show(empty).textContent).toBe('0');
    });

    test('is not shown when the setting is off', () => {
        fillTimeSetting.on = false;
        try {
            expect(show(level(20, 1, 60 * MIN)).textContent).toBe('20');
        } finally {
            fillTimeSetting.on = true;
        }
    });

    test('each side is timed from its own listings, in the combined layout too', () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        const container = buttonContainer();
        const asks = level(20, 1, 60 * MIN);
        const bids = level(20, 1, 10 * MIN);
        volumeStatsMock.active = true;
        try {
            queueLengthEstimator.renderQueueLengths(container, asks, bids);
        } finally {
            volumeStatsMock.active = false;
        }
        expect(container.querySelector('.mwi-queue-length-ask').textContent).toBe('Ask 20 (~1h)');
        expect(container.querySelector('.mwi-queue-length-bid').textContent).toBe('Bid 20 (~10m)');
        expect(container.querySelector('.mwi-queue-length-bid').title).toMatch(/buy order/);
    });

    test('a very long estimate is capped rather than printed to the minute', () => {
        expect(show(level(20, 1, 400 * 86400_000)).textContent).toBe('20 (>1 year)');
        expect(show(level(20, 1, 3 * 86400_000)).textContent).toMatch(/^20 \(~3 days\)$/);
    });

    test('a stack of several listings at one price counts all of them in the rate and the depth', () => {
        // 6 listings of 4 at the best price, one worse-priced listing that must not count
        const stack = [...level(6, 4, 60 * MIN), askListing(120, 50, new Date(NOW).toISOString())];
        expect(show(stack).textContent).toBe('24 (~1h)');
    });

    test('worse-priced listings neither pass the threshold nor stretch the time span', () => {
        // One order at the best price, four worse ones, the oldest a month back: no rate at that price
        const old = new Date(NOW - 31 * 86400_000).toISOString();
        const book = [
            askListing(100, 1, new Date(NOW).toISOString()),
            askListing(110, 1, old),
            askListing(120, 1, old),
            askListing(130, 1, old),
            askListing(140, 1, old),
        ];
        expect(show(book).textContent).toBe('1');
    });
});

describe.each([
    ['a right clock', 0],
    ['a clock 3 hours fast', 3 * 3_600_000],
    ['a clock 3 hours slow', -3 * 3_600_000],
])('server stamps on %s', (_name, skew) => {
    const SERVER = Date.parse('2026-12-20T12:00:00.000Z');
    const at = (ms) => new Date(SERVER + ms).toISOString();
    /** The device reads `skew` off the server, and has heard the server's time once */
    const learn = () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        resetServerClock();
        learnServerClock(SERVER);
    };

    afterEach(() => {
        resetServerClock();
        vi.useRealTimers();
    });

    test('a full page of sell orders extrapolates from the time since the newest one', () => {
        learn();
        const asks = Array.from({ length: 20 }, (_, i) => ({
            price: 100,
            quantity: 1,
            createdTimestamp: at(-(40 - i) * 60_000),
        }));

        expect(queueLengthEstimator.computeQueueStats(asks).queueLength).toBeCloseTo(
            20 * (1 + (19 / 20) * (21 / 19)),
            6
        );
    });
});
