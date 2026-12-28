/** @vitest-environment happy-dom
 *
 * Renders the panel against a real DOM (the game's `MarketplacePanel_currentItem`
 * card, minimally reproduced) and a mocked `market-history-api.js`, following
 * the pattern in AGENTS.md ("Testing something that draws"): mock the game and
 * anything reaching storage, drive the pieces directly rather than through
 * timers, and assert nothing failed to draw.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ market_pooledHistory: true, market_volumeStats: true }));

/** Per-key subscriber lists, so a test can flip a setting and fire the module's own listener. */
const settingChangeCallbacks = vi.hoisted(() => ({}));

const historyApi = vi.hoisted(() => ({
    rows: null,
    cooldownMs: 0,
    fetchHistory: vi.fn(async () => historyApi.rows),
    currentSource: vi.fn(() => ({ key: 'mooket2', label: 'mooket II (Q7)', hasVolume: true, avgLabel: 'Avg' })),
    cooldownRemainingMs: vi.fn((sourceKey) => (sourceKey === 'mooket2' ? historyApi.cooldownMs : 0)),
}));

const storageMock = vi.hoisted(() => ({
    getJSON: vi.fn(async () => null),
    setJSON: vi.fn(async () => true),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings[key],
        onSettingChange: (key, callback) => {
            (settingChangeCallbacks[key] ||= []).push(callback);
            return () => {};
        },
    },
}));

/**
 * Set a setting and fire the module's own `onSettingChange` subscribers for it,
 * the way `config.js` would when the player flips it mid-session.
 * @param {string} key
 * @param {boolean} value
 */
function setSetting(key, value) {
    settings[key] = value;
    for (const callback of settingChangeCallbacks[key] || []) callback(value);
}
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: vi.fn(() => () => {}) } }));
vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('./mooket/market-history-api.js', () => ({ default: historyApi }));

const { default: marketVolumeStats, isVolumeStatsCompact } = await import('./market-volume-stats.js');
const { default: domObserver } = await import('../../core/dom-observer.js');
const { getCleanupRegistryCensus } = await import('../../utils/cleanup-registry.js');

/** Builds a minimal stand-in for the game's current-item card, holding one item's sprite `use` and enhancement badge. */
function buildCurrentItem(itemHrid, enhancementLevel = 0) {
    document.body.innerHTML = '';
    const currentItem = document.createElement('div');
    currentItem.className = 'MarketplacePanel_currentItem__abc';
    currentItem.innerHTML = `
        <svg><use href="#${itemHrid.replace('/items/', '')}"></use></svg>
        <div class="Item_enhancementLevel__x">+${enhancementLevel}</div>
    `;
    document.body.appendChild(currentItem);
    // happy-dom's SVGAnimatedString on `use.href` needs `baseVal` to read like the browser's
    const use = currentItem.querySelector('use');
    Object.defineProperty(use, 'href', { value: { baseVal: use.getAttribute('href') } });
    return currentItem;
}

function panelText() {
    return document.querySelector('.mwi-volume-stats')?.textContent ?? '';
}

/** Hover notes on the stats rows, in row order */
function rowNotes() {
    return [...document.querySelectorAll('.mwi-volume-stats table tr[title]')].map((tr) => tr.title);
}

beforeEach(() => {
    settings.market_pooledHistory = true;
    settings.market_volumeStats = true;
    historyApi.rows = null;
    historyApi.cooldownMs = 0;
    historyApi.fetchHistory.mockClear();
    domObserver.onClass.mockClear();
    document.body.innerHTML = '';
});

afterEach(() => {
    marketVolumeStats.disable();
    document.body.innerHTML = '';
});

describe('gating', () => {
    test('nothing is drawn when pooled history is off', async () => {
        settings.market_pooledHistory = false;
        buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.update();
        expect(document.querySelector('.mwi-volume-stats')).toBeNull();
        expect(historyApi.fetchHistory).not.toHaveBeenCalled();
    });

    test('nothing is drawn when the stats setting itself is off', async () => {
        settings.market_volumeStats = false;
        buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        expect(document.querySelector('.mwi-volume-stats')).toBeNull();
        expect(historyApi.fetchHistory).not.toHaveBeenCalled();
    });
});

describe('rendering', () => {
    test('draws the 1d/3d/5d table for a normal fetch', async () => {
        const recentHour = Math.floor(Date.now() / 3600_000) - 1;
        historyApi.rows = [
            { a: 110, b: 90, p: 100, v: 10, time: recentHour * 3600 },
            { a: 110, b: 90, p: 120, v: 5, time: recentHour * 3600 + 10 },
        ];
        buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(
            document.querySelector('.MarketplacePanel_currentItem__abc'),
            '/items/coin',
            0,
            '/items/coin:0',
            false
        );

        const text = panelText();
        expect(text).not.toContain('could not be drawn');
        expect(text).toContain('1d');
        expect(text).toContain('3d');
        expect(text).toContain('5d');
        expect(text).toContain('Average');
        expect(text).toContain('Bought/Sold');
    });

    test('a fetch that answers null with no active cool-down shows a reachability error, not a blank "no trades"', async () => {
        historyApi.rows = null;
        historyApi.cooldownMs = 0;
        const currentItem = buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        expect(panelText()).toContain('could not reach');
    });

    describe('after the server could not be reached', () => {
        const recentRow = () => ({ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 });

        async function openUnreachable() {
            vi.useFakeTimers();
            historyApi.rows = null;
            historyApi.cooldownMs = 0;
            buildCurrentItem('/items/coin');
            await marketVolumeStats.initialize();
            await vi.advanceTimersByTimeAsync(5_000);
            expect(panelText()).toContain('could not reach');
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(1);
        }

        afterEach(() => {
            vi.useRealTimers();
        });

        test('retries at 30 s, 2 min and 10 min, then stops', async () => {
            await openUnreachable();
            expect(panelText()).toContain('30s');
            await vi.advanceTimersByTimeAsync(31_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(121_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(3);
            await vi.advanceTimersByTimeAsync(601_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(4);
            expect(panelText()).not.toContain('trying again');
            await vi.advanceTimersByTimeAsync(3_600_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(4);
        });

        test('a retry that gets through draws the table', async () => {
            await openUnreachable();
            historyApi.rows = [recentRow()];
            await vi.advanceTimersByTimeAsync(31_000);
            expect(panelText()).toContain('Average');
            expect(document.querySelector('.mwi-volume-stats-retry')).toBeNull();
        });

        test('the Retry button refetches at once and the backoff starts over', async () => {
            await openUnreachable();
            document.querySelector('.mwi-volume-stats-retry').click();
            await vi.advanceTimersByTimeAsync(10);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(2);
            expect(panelText()).toContain('30s');
        });

        test('closing the panel or turning the feature off cancels the pending retry', async () => {
            await openUnreachable();
            marketVolumeStats.removePanel();
            await vi.advanceTimersByTimeAsync(700_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(1);
        });
    });

    test('a fetch that answers null during a cool-down says so and roughly how long is left', async () => {
        historyApi.rows = null;
        historyApi.cooldownMs = 90_000;
        const currentItem = buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        expect(panelText()).toContain('busy');
    });

    describe('the retry the busy status promises', () => {
        const recentRow = () => ({ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 });

        /** Open Coin while the pool is cooling down, through the real `update()` path. */
        async function openWhileBusy() {
            vi.useFakeTimers();
            historyApi.rows = null;
            historyApi.cooldownMs = 90_000;
            buildCurrentItem('/items/coin');
            await marketVolumeStats.initialize();
            await vi.advanceTimersByTimeAsync(5_000);
            expect(panelText()).toContain('retrying in');
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(1);
            historyApi.cooldownMs = 0;
            historyApi.rows = [recentRow()];
        }

        afterEach(() => {
            vi.useRealTimers();
        });

        test('happens once the cool-down lifts, and draws the table', async () => {
            await openWhileBusy();
            await vi.advanceTimersByTimeAsync(80_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(10_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(2);
            expect(panelText()).toContain('Average');
            expect(panelText()).not.toContain('busy');
        });

        test('is armed again when the pool is still busy', async () => {
            await openWhileBusy();
            historyApi.rows = null;
            historyApi.cooldownMs = 120_000;
            await vi.advanceTimersByTimeAsync(90_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(2);
            expect(panelText()).toContain('retrying in');

            historyApi.cooldownMs = 0;
            historyApi.rows = [recentRow()];
            await vi.advanceTimersByTimeAsync(121_000);
            expect(panelText()).toContain('Average');
        });

        test('does not happen after the feature is turned off', async () => {
            await openWhileBusy();
            marketVolumeStats.disable();
            await vi.advanceTimersByTimeAsync(200_000);
            expect(historyApi.fetchHistory).toHaveBeenCalledTimes(1);
            expect(document.querySelector('.mwi-volume-stats')).toBeNull();
        });

        test('does not refetch another item opened in the meantime', async () => {
            await openWhileBusy();
            buildCurrentItem('/items/milk');
            marketVolumeStats.update();
            await vi.advanceTimersByTimeAsync(200_000);
            expect(historyApi.fetchHistory.mock.calls.map(([hrid]) => hrid)).toEqual(['/items/coin', '/items/milk']);
            expect(panelText()).toContain('Average');
        });
    });

    test('an item with rows but no real trades says so rather than drawing zeros as data', async () => {
        historyApi.rows = [];
        const currentItem = buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        expect(panelText()).toContain('No trades');
    });

    test('volume with no trade price is not labelled "no trades"', async () => {
        // A volume-bearing source can report traded volume for hours whose price is missing
        const recentHour = Math.floor(Date.now() / 3600_000) - 1;
        historyApi.rows = [
            { a: 620_000_000, b: 600_000_000, p: 0, v: 2, time: recentHour * 3600 },
            { a: 630_000_000, b: 610_000_000, p: 0, v: 1, time: recentHour * 3600 + 10 },
        ];
        const currentItem = buildCurrentItem('/items/furious_spear', 10);
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/furious_spear:10';
        await marketVolumeStats.fetchAndRender(
            currentItem,
            '/items/furious_spear',
            10,
            '/items/furious_spear:10',
            false
        );

        const notes = rowNotes();
        expect(notes.join(' ')).not.toContain('No trades');
        expect(notes.join(' ')).toContain('Trade prices unavailable');
    });

    test('an item with ask/bid history but no trades in the window still renders the table, not "No trades"', async () => {
        // The live shape a September 2026 probe found: `/items/furious_spear`
        // level 10's order book (Ask 1280M, several bids) has 120 rows of
        // ask/bid with p and v both 0 on every one — no trade to report, but
        // very much not "no history".
        const recentHour = Math.floor(Date.now() / 3600_000) - 1;
        historyApi.rows = [
            { a: 620_000_000, b: 600_000_000, p: 0, v: 0, time: recentHour * 3600 },
            { a: 630_000_000, b: 610_000_000, p: 0, v: 0, time: recentHour * 3600 + 10 },
        ];
        const currentItem = buildCurrentItem('/items/furious_spear', 10);
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/furious_spear:10';
        await marketVolumeStats.fetchAndRender(
            currentItem,
            '/items/furious_spear',
            10,
            '/items/furious_spear:10',
            false
        );

        const text = panelText();
        expect(text).not.toContain('No trades in this window');
        expect(text).not.toContain('could not be drawn');
        expect(text).toContain('1d');
        // The note rides on the row it describes, as a marker and a hover, not as a line of its own
        expect(rowNotes()).toContain('No trades in the last day — figures are from the ask/bid only.');
        expect(text).not.toContain('ask/bid only');
        // Ask/bid mid fallback for Average/Median, "—/—" (no basis) for Min/Max,
        // not a zero read as real data.
        const rows = [...document.querySelectorAll('.mwi-volume-stats table tr')].map((tr) =>
            [...tr.querySelectorAll('td')].map((td) => td.textContent)
        );
        const oneDayRow = rows.find((r) => r[0] === '1d*');
        const [, avgCell, medianCell, volumeCell, buySellCell, minMaxCell] = oneDayRow;
        expect(avgCell).toBe('615M');
        expect(medianCell).toBe('615M');
        expect(volumeCell).toBe('0');
        expect(buySellCell).toBe('0/0');
        expect(minMaxCell).toBe('—/—');
    });

    describe("mooket I with mooket II's volume merged in", () => {
        const merged = {
            key: 'mooket1',
            label: 'mooket I (IOMisaka)',
            hasVolume: true,
            volumeFrom: 'mooket2',
            volumeLabel: 'mooket II',
            hasTradeSplit: false,
            variant: '+vol',
            avgLabel: 'Mid',
        };
        const headerCells = () =>
            [...document.querySelectorAll('.mwi-volume-stats table tr:first-child td')].map((td) => td.textContent);

        test('shows Volume, names its source, and hides the Bought/Sold estimate it cannot make', async () => {
            historyApi.currentSource.mockReturnValue(merged);
            historyApi.rows = [{ a: 100, b: 80, p: 90, v: 12, time: Math.floor(Date.now() / 1000) - 3600 }];
            const currentItem = buildCurrentItem('/items/coin');
            await marketVolumeStats.initialize();
            marketVolumeStats.currentKey = '/items/coin:0';
            await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

            expect(panelText()).not.toContain('could not be drawn');
            expect(headerCells()).toContain('Volume');
            expect(headerCells()).not.toContain('Bought/Sold');
            expect(document.querySelector('.mwi-volume-stats').title).toContain('Volume is from mooket II');
        });

        test('refreshes the open item as the volume opt-in and history source change', async () => {
            vi.useFakeTimers();
            try {
                const plain = { key: 'mooket1', label: 'mooket I (IOMisaka)', hasVolume: false, avgLabel: 'Mid' };
                const mooket2 = { key: 'mooket2', label: 'mooket II (Q7)', hasVolume: true, avgLabel: 'Avg' };
                const quote = { a: 100, b: 80, p: 90, v: 0, time: Math.floor(Date.now() / 1000) - 3600 };
                historyApi.currentSource.mockReturnValue(plain);
                historyApi.rows = [quote];

                buildCurrentItem('/items/furious_spear', 10);
                await marketVolumeStats.initialize();
                await vi.advanceTimersByTimeAsync(50);
                expect(headerCells()).toContain('Average');
                expect(headerCells()).not.toContain('Volume');
                expect(historyApi.fetchHistory).toHaveBeenCalledTimes(1);

                historyApi.currentSource.mockReturnValue(merged);
                historyApi.rows = [{ ...quote, v: 17 }];
                setSetting('market_historyVolumeFromMooket2', true);
                await vi.advanceTimersByTimeAsync(50);
                expect(headerCells()).toContain('Volume');
                expect(headerCells()).not.toContain('Bought/Sold');
                expect(historyApi.fetchHistory).toHaveBeenCalledTimes(2);

                historyApi.currentSource.mockReturnValue(plain);
                historyApi.rows = [quote];
                setSetting('market_historyVolumeFromMooket2', false);
                await vi.advanceTimersByTimeAsync(50);
                expect(headerCells()).not.toContain('Volume');
                expect(historyApi.fetchHistory).toHaveBeenCalledTimes(3);

                historyApi.currentSource.mockReturnValue(mooket2);
                historyApi.rows = [{ ...quote, v: 5 }];
                setSetting('market_historySource', 'mooket2');
                await vi.advanceTimersByTimeAsync(50);
                expect(headerCells()).toContain('Bought/Sold');
                expect(historyApi.fetchHistory).toHaveBeenLastCalledWith('/items/furious_spear', 10, 5, {
                    force: false,
                });
                expect(historyApi.fetchHistory).toHaveBeenCalledTimes(4);

                setSetting('market_historyVolumeFromMooket2', true);
                await vi.advanceTimersByTimeAsync(50);
                expect(historyApi.fetchHistory).toHaveBeenCalledTimes(4);
            } finally {
                delete settings.market_historySource;
                delete settings.market_historyVolumeFromMooket2;
                vi.useRealTimers();
            }
        });

        test('the opt-in turned off while the lookup waits never renders plain zeros as merged volume', async () => {
            const plain = { key: 'mooket1', label: 'mooket I (IOMisaka)', hasVolume: false, avgLabel: 'Mid' };
            const time = Math.floor(Date.now() / 1000) - 3600;
            historyApi.currentSource.mockReturnValue(merged);
            let calls = 0;
            historyApi.fetchHistory.mockImplementation(async () => {
                calls += 1;
                if (calls === 1) {
                    // the setting goes off during the wait; the answer is plain mooket I's v:0 placeholder
                    historyApi.currentSource.mockReturnValue(plain);
                    return [{ a: 100, b: 80, p: 90, v: 0, time }];
                }
                return [{ a: 100, b: 80, p: 90, v: 0, time }];
            });
            const currentItem = buildCurrentItem('/items/coin');
            await marketVolumeStats.initialize();
            marketVolumeStats.currentKey = '/items/coin:0';
            await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

            expect(calls).toBe(2);
            expect(headerCells()).not.toContain('Volume');
            expect(document.querySelector('.mwi-volume-stats').title).not.toContain('Volume is from');
            historyApi.fetchHistory.mockImplementation(async () => historyApi.rows);
        });

        test('merged volume that did not come back shows no Volume column, not a column of zeros', async () => {
            historyApi.currentSource.mockReturnValue(merged);
            historyApi.rows = [{ a: 100, b: 80, p: 90, v: null, time: Math.floor(Date.now() / 1000) - 3600 }];
            const currentItem = buildCurrentItem('/items/coin');
            await marketVolumeStats.initialize();
            marketVolumeStats.currentKey = '/items/coin:0';
            await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

            expect(headerCells()).not.toContain('Volume');
            expect(headerCells()).toContain('Average');
        });
    });

    test('a volume-less source (mooket I) hides Volume/Bought-Sold and notes why, without showing zeros as data', async () => {
        historyApi.currentSource.mockReturnValue({
            key: 'mooket1',
            label: 'mooket I (IOMisaka)',
            hasVolume: false,
            avgLabel: 'Mid',
        });
        historyApi.rows = [{ a: 100, b: 80, p: 90, v: 0, time: Math.floor(Date.now() / 1000) - 3600 }];
        const currentItem = buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        const text = panelText();
        expect(text).not.toContain('could not be drawn');
        // The note names the hidden columns to explain why they are gone, so it
        // is the header row — not the whole panel's text — that must lack them.
        expect(document.querySelector('.mwi-volume-stats').title).toContain('no volume data');
        const headerCells = [...document.querySelectorAll('.mwi-volume-stats table tr:first-child td')].map(
            (td) => td.textContent
        );
        expect(headerCells).not.toContain('Bought/Sold');
        expect(headerCells).not.toContain('Volume');
        expect(headerCells).toContain('Average');
    });
});

describe('stale response guard', () => {
    test('a slow response for a previously-selected item does not overwrite the current one', async () => {
        const currentItem = buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();

        let resolveFirst;
        historyApi.fetchHistory.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );

        // Select item A: the fetch is left hanging
        marketVolumeStats.currentKey = '/items/coin:0';
        const firstFetch = marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        // The player switches to item B before A's request answers
        historyApi.rows = [{ a: 100, b: 80, p: 90, v: 3, time: Math.floor(Date.now() / 1000) - 3600 }];
        marketVolumeStats.currentKey = '/items/gem:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/gem', 0, '/items/gem:0', false);
        const afterB = panelText();

        // A's stale response now arrives
        resolveFirst([{ a: 999, b: 999, p: 999, v: 999, time: Math.floor(Date.now() / 1000) - 3600 }]);
        await firstFetch;

        expect(panelText()).toBe(afterB);
    });

    test('a teardown mid-flight discards the response instead of rendering into a disabled panel', async () => {
        const currentItem = buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();

        let resolveFetch;
        historyApi.fetchHistory.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );
        marketVolumeStats.currentKey = '/items/coin:0';
        const pending = marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        marketVolumeStats.disable();
        resolveFetch([{ a: 100, b: 80, p: 90, v: 3, time: Math.floor(Date.now() / 1000) - 3600 }]);
        await pending;

        expect(document.querySelector('.mwi-volume-stats')).toBeNull();
    });

    test('an enhancement badge that settles without ever inserting a node is still picked up, not left on the first read forever', async () => {
        // `domObserver` (src/core/dom-observer.js) only watches `addedNodes` —
        // it has no `attributes: true` anywhere. Direct in-page navigation to an
        // equipment item reuses the existing current-item node and updates the
        // enhancement-level badge's *text* in place once the tile finishes
        // rendering, which produces no mutation this module's observer would
        // ever see. A pop-out/tab view paints the badge once on first mount and
        // has no such gap, which is why only direct navigation showed the
        // stall. Without the bounded settle-check re-running `update()`, this
        // module would stay on whatever it first read (or whatever that first,
        // possibly-discarded fetch produced) forever.
        vi.useFakeTimers();
        try {
            const currentItem = buildCurrentItem('/items/stalactite_spear', 0);
            currentItem.querySelector('[class*="Item_enhancementLevel"]').remove();
            await marketVolumeStats.initialize();

            historyApi.rows = [{ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 }];
            marketVolumeStats.update();
            await vi.advanceTimersByTimeAsync(0);
            expect(marketVolumeStats.currentKey).toBe('/items/stalactite_spear:0');

            // The badge settles by mutating existing text -- no added node, so
            // domObserver's `MarketplacePanel_orderBooksContainer` watch never
            // fires again for this.
            const badge = document.createElement('div');
            badge.className = 'Item_enhancementLevel__x';
            badge.textContent = '+20';
            currentItem.appendChild(badge);

            // Nothing but the bounded settle-check will ever call `update()` again.
            await vi.advanceTimersByTimeAsync(500);

            expect(marketVolumeStats.currentKey).toBe('/items/stalactite_spear:20');
            expect(panelText()).not.toContain('Loading');
            expect(panelText()).toContain('1d');
        } finally {
            vi.useRealTimers();
        }
    });

    test('a response discarded while `currentKey` was briefly elsewhere does not leave the panel stuck on Loading forever', async () => {
        // The exact shape the maintainer traced through: `currentKey` moves
        // away and back before a request answers (the current-item element
        // briefly vanishing mid-render and reappearing on the same item and
        // level is one way this happens; `removePanel()` nulling `currentKey`
        // is the specific path in `update()`). `fetchAndRender`'s guard
        // correctly discards the response, since it no longer matches what is
        // current at the moment it checks — but once `currentKey` settles back
        // to that same key, nothing else was ever going to fetch it again.
        const currentItem = buildCurrentItem('/items/stalactite_spear', 0);
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/stalactite_spear:0';

        let resolveFetch;
        historyApi.fetchHistory.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );
        const pending = marketVolumeStats.fetchAndRender(
            currentItem,
            '/items/stalactite_spear',
            0,
            '/items/stalactite_spear:0',
            false
        );
        expect(panelText()).toContain('Loading');

        marketVolumeStats.currentKey = '/items/other:0';
        resolveFetch([{ a: 999, b: 999, p: 999, v: 999, time: Math.floor(Date.now() / 1000) - 3600 }]);
        await pending;
        marketVolumeStats.currentKey = '/items/stalactite_spear:0';
        expect(panelText()).toContain('Loading'); // discarded: nothing rendered for it yet

        // The observer fires again for this exact, unchanged key (an order-book
        // mutation, say). Pre-fix, `update()` sees `key === currentKey` and
        // simply reattaches this same stale "Loading" panel, forever.
        historyApi.rows = [{ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 }];
        marketVolumeStats.update();
        await vi.waitFor(() => expect(panelText()).toContain('1d'));
        expect(panelText()).not.toContain('Loading');
    });
});

describe('a recreated panel for the same item', () => {
    test('is filled again instead of staying blank behind the loaded-key fast path', async () => {
        historyApi.rows = [
            { a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 },
            { a: 110, b: 90, p: 120, v: 5, time: Math.floor(Date.now() / 1000) - 3500 },
        ];
        buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        marketVolumeStats.update();
        await vi.waitFor(() => expect(marketVolumeStats.loadedKey).toBe('/items/coin:0'));
        expect(panelText()).toContain('1d');

        // The card is replaced by a new node for the same item with no empty selection in between
        buildCurrentItem('/items/coin');
        marketVolumeStats.update();
        await vi.waitFor(() => expect(panelText()).toContain('1d'));
        expect(document.querySelectorAll('.mwi-volume-stats')).toHaveLength(1);
    });
});

describe('navigating from "View All Enhancement Levels"', () => {
    test('picking a level from the all-levels list reuses the same card — no added node for domObserver to see — and is still picked up', async () => {
        // On live, an equipment order book reached by opening "View All
        // Enhancement Levels" and then clicking one level reuses the same
        // current-item card and order-book container the list itself was
        // already showing: only the icon's `<use>` href and the
        // enhancement-level badge *text* change in place. `domObserver`
        // dispatches on `addedNodes` only (its mock here always returns a
        // no-op unregister, standing in for that), so nothing in this test
        // ever calls `scheduleUpdate()` through that channel after the first
        // mount — only `watchItemChanges()`'s own `MutationObserver` can pick
        // this up.
        const currentItem = buildCurrentItem('/items/furious_spear', 0);
        await marketVolumeStats.initialize();

        historyApi.rows = [
            { a: 620_000_000, b: 600_000_000, p: 600_000_000, v: 1, time: Math.floor(Date.now() / 1000) - 3600 },
        ];
        // Stand-in for the initial mount's own `addedNodes` mutation, the one
        // real event this module ever gets from `domObserver` for this card.
        marketVolumeStats.update();
        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/furious_spear:0'));

        // Picking level 10 from the all-levels list: same node, same href
        // target item, only the badge text changes.
        historyApi.rows = [
            { a: 1_280_000_000, b: 1_200_000_000, p: 0, v: 0, time: Math.floor(Date.now() / 1000) - 3600 },
        ];
        currentItem.querySelector('[class*="Item_enhancementLevel"]').textContent = '+10';

        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/furious_spear:10'));
        expect(panelText()).not.toContain('Loading');
    });

    test('a +0 card gaining its level badge as a new node is picked up (measured on the game client)', async () => {
        // In the game a +0 order book has no badge element at all; picking +20 from
        // the all-levels list inserts one, so no text or href changes in place
        const currentItem = buildCurrentItem('/items/furious_spear', 0);
        currentItem.querySelector('[class*="Item_enhancementLevel"]').remove();
        await marketVolumeStats.initialize();
        historyApi.rows = [{ a: 100, b: 80, p: 90, v: 3, time: Math.floor(Date.now() / 1000) - 3600 }];
        marketVolumeStats.update();
        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/furious_spear:0'));

        const badge = document.createElement('div');
        badge.className = 'Item_enhancementLevel__x';
        badge.textContent = '+20';
        currentItem.appendChild(badge);

        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/furious_spear:20'));
    });

    test('a new current-item card replacing the old one is picked up (measured on the game client)', async () => {
        // Going from one item to another can swap in a fresh card while the order-book
        // container stays, so neither the container match nor the old card's watch fires
        buildCurrentItem('/items/furious_spear', 20);
        await marketVolumeStats.initialize();
        historyApi.rows = [{ a: 100, b: 80, p: 90, v: 3, time: Math.floor(Date.now() / 1000) - 3600 }];
        marketVolumeStats.update();
        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/furious_spear:20'));

        const [, classes, onMatch] = domObserver.onClass.mock.calls.at(-1);
        expect(classes).toContain('MarketplacePanel_currentItem');

        const fresh = buildCurrentItem('/items/eye_watch', 12);
        onMatch(fresh);

        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/eye_watch:12'));
    });

    test('switching to a different item entirely through the same reused card is also picked up', async () => {
        const currentItem = buildCurrentItem('/items/furious_spear', 0);
        await marketVolumeStats.initialize();
        historyApi.rows = [{ a: 100, b: 80, p: 90, v: 3, time: Math.floor(Date.now() / 1000) - 3600 }];
        marketVolumeStats.update();
        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/furious_spear:0'));

        // The item icon's `<use>` href swaps in place, no node added/removed.
        // The attribute itself is what the observer watches; `href.baseVal` is
        // the fixed stand-in object `buildCurrentItem` gave it for happy-dom
        // (see there) and is mutated the same way the browser's own
        // `SVGAnimatedString` would reflect the attribute change.
        const use = currentItem.querySelector('use');
        use.setAttribute('href', '#coin');
        use.href.baseVal = '#coin';

        await vi.waitFor(() => expect(marketVolumeStats.currentKey).toBe('/items/coin:0'));
    });
});

describe('panel placement', () => {
    test('the panel is an absolutely-positioned overlay anchored to the item card, adding no height to the page', async () => {
        document.body.innerHTML = '';
        const infoContainer = document.createElement('div');
        infoContainer.className = 'MarketplacePanel_infoContainer__q';

        const currentItem = document.createElement('div');
        currentItem.className = 'MarketplacePanel_currentItem__abc';
        currentItem.innerHTML = `<svg><use href="#coin"></use></svg>`;
        const use = currentItem.querySelector('use');
        Object.defineProperty(use, 'href', { value: { baseVal: use.getAttribute('href') } });

        const range = document.createElement('div');
        range.className = 'MarketplacePanel_tradableRange__z';
        range.textContent = 'Tradable range: 100 - 200';

        infoContainer.append(currentItem, range);
        document.body.appendChild(infoContainer);

        historyApi.rows = [{ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 }];
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);

        const panel = document.querySelector('.mwi-volume-stats');
        expect(panel).not.toBeNull();
        // A child of the item card, absolutely positioned over its top-right
        // corner: it never pushes the "Tradable range" line (or anything else
        // in the info container) down, unlike the in-flow grid placement this
        // replaces.
        expect(currentItem.contains(panel)).toBe(true);
        expect(panel.style.position).toBe('absolute');
        expect(range.previousElementSibling).toBe(currentItem);
    });

    test('re-attaching does not duplicate the panel or leave a stray copy elsewhere', async () => {
        document.body.innerHTML = '';
        const currentItem = document.createElement('div');
        currentItem.className = 'MarketplacePanel_currentItem__abc';
        currentItem.innerHTML = `<svg><use href="#coin"></use></svg>`;
        const use = currentItem.querySelector('use');
        Object.defineProperty(use, 'href', { value: { baseVal: use.getAttribute('href') } });
        document.body.appendChild(currentItem);

        historyApi.rows = [{ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 }];
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(currentItem, '/items/coin', 0, '/items/coin:0', false);
        marketVolumeStats.attachPanel(currentItem);

        expect(document.querySelectorAll('.mwi-volume-stats')).toHaveLength(1);
    });
});

describe('mid-session live start', () => {
    test('turning Price History on after a start with it off initializes the module without a reload', async () => {
        settings.market_pooledHistory = false;
        buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        expect(marketVolumeStats.isInitialized).toBe(false);
        expect(document.querySelector('.mwi-volume-stats')).toBeNull();

        setSetting('market_pooledHistory', true);
        // The listener's own `initialize()` call is async (it awaits column
        // prefs); let it finish.
        await Promise.resolve();
        await Promise.resolve();

        expect(marketVolumeStats.isInitialized).toBe(true);
    });

    test('turning either gating setting off stops the module cleanly', async () => {
        buildCurrentItem('/items/coin');
        await marketVolumeStats.initialize();
        expect(marketVolumeStats.isInitialized).toBe(true);

        setSetting('market_volumeStats', false);

        expect(marketVolumeStats.isInitialized).toBe(false);
        expect(document.querySelector('.mwi-volume-stats')).toBeNull();
    });
});

describe('fitting beside the Buy button', () => {
    const rect = (left, top, width, height) => ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
    });

    const setup = (buyLeft) => {
        const row = document.createElement('div');
        row.className = 'MarketplacePanel_newListingButtonsContainer__x';
        const sell = document.createElement('button');
        const buy = document.createElement('button');
        row.append(sell, buy);
        const panel = document.createElement('div');
        panel.className = 'mwi-volume-stats';
        document.body.append(row, panel);
        panel.getBoundingClientRect = () => rect(100, 0, 400, 100);
        buy.getBoundingClientRect = () => rect(buyLeft, 60, 120, 30);
        return panel;
    };

    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('scales the overlay down so it stops short of the Buy button', () => {
        // 400 wide from x=100 would reach 500; the Buy button starts at 400
        const panel = setup(400);
        marketVolumeStats.fitPanel(panel);
        expect(panel.style.transform).toBe('scale(0.730)');
        expect(panel.style.transformOrigin).toBe('top left');
    });

    test('leaves a wide layout untouched', () => {
        const panel = setup(700);
        marketVolumeStats.fitPanel(panel);
        expect(panel.style.transform).toBe('');
    });

    test('never shrinks below the readable minimum', () => {
        const panel = setup(150);
        marketVolumeStats.fitPanel(panel);
        expect(panel.style.transform).toBe('scale(0.550)');
    });
});

describe('watchPanelFit teardown bookkeeping', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    /** A fresh info-container + overlay pair, the way React re-creates them on every item change */
    function newArea() {
        const area = document.createElement('div');
        area.className = 'MarketplacePanel_infoContainer__x';
        const panel = document.createElement('div');
        panel.className = 'mwi-volume-stats';
        area.appendChild(panel);
        document.body.appendChild(area);
        return panel;
    }

    test('watching several distinct areas across a session registers only one teardown cleanup', () => {
        const before = getCleanupRegistryCensus().cleanups;

        // Five item changes, each swapping in a brand-new info-container node —
        // exactly what watchPanelFit() sees on every renderTable() in real use.
        for (let i = 0; i < 5; i++) {
            marketVolumeStats.watchPanelFit(newArea());
        }

        // Before the fix, every distinct area pushed its own customCleanup closure
        // into the registry, growing it without bound for the life of the tab.
        expect(getCleanupRegistryCensus().cleanups - before).toBe(1);
    });

    test('disable() lets a later watch register its cleanup again', () => {
        marketVolumeStats.watchPanelFit(newArea());
        const afterFirstWatch = getCleanupRegistryCensus().cleanups;

        marketVolumeStats.disable();
        expect(getCleanupRegistryCensus().cleanups).toBe(afterFirstWatch - 1);

        marketVolumeStats.watchPanelFit(newArea());
        expect(getCleanupRegistryCensus().cleanups).toBe(afterFirstWatch);
    });
});

describe('concurrent initialize() calls', () => {
    test('two calls before loadColumnPrefs resolves register the order-book observer once', async () => {
        let release;
        storageMock.getJSON.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve(null);
                })
        );
        buildCurrentItem('/items/coin');

        const first = marketVolumeStats.initialize();
        const second = marketVolumeStats.initialize();
        release();
        await Promise.all([first, second]);

        expect(domObserver.onClass).toHaveBeenCalledTimes(1);
        expect(marketVolumeStats.isInitialized).toBe(true);
    });

    test('disable() during an in-flight initialize() ends disabled, and a later call still works', async () => {
        let release;
        storageMock.getJSON.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve(null);
                })
        );
        buildCurrentItem('/items/coin');

        const pending = marketVolumeStats.initialize();
        marketVolumeStats.disable();
        release();
        await pending;

        expect(marketVolumeStats.isInitialized).toBe(false);
        expect(domObserver.onClass).not.toHaveBeenCalled();

        await marketVolumeStats.initialize();
        expect(marketVolumeStats.isInitialized).toBe(true);
        expect(domObserver.onClass).toHaveBeenCalledTimes(1);
    });
});

describe('column menu outside-click listener', () => {
    function newPanel() {
        const area = document.createElement('div');
        area.className = 'MarketplacePanel_infoContainer__x';
        const panel = document.createElement('div');
        panel.className = 'mwi-volume-stats';
        panel.appendChild(document.createElement('div'));
        area.appendChild(panel);
        document.body.appendChild(area);
        return panel;
    }

    afterEach(() => {
        vi.useRealTimers();
    });

    test('opening and closing the menu many times leaves no listener behind', () => {
        vi.useFakeTimers();
        const panel = newPanel();
        const before = getCleanupRegistryCensus().listeners;

        for (let i = 0; i < 5; i++) {
            marketVolumeStats.toggleColumnMenu(panel);
            vi.advanceTimersByTime(1);
            expect(getCleanupRegistryCensus().listeners - before).toBe(1);
            marketVolumeStats.toggleColumnMenu(panel);
        }

        expect(getCleanupRegistryCensus().listeners).toBe(before);
        expect(panel.querySelector('.mwi-volume-stats-menu')).toBeNull();
    });

    test('a close inside the first tick never arms the listener', () => {
        vi.useFakeTimers();
        const panel = newPanel();
        const before = getCleanupRegistryCensus().listeners;

        marketVolumeStats.toggleColumnMenu(panel);
        marketVolumeStats.toggleColumnMenu(panel);
        vi.advanceTimersByTime(1);

        expect(getCleanupRegistryCensus().listeners).toBe(before);
    });

    test('an outside click closes the menu and releases its listener', () => {
        vi.useFakeTimers();
        const panel = newPanel();
        const before = getCleanupRegistryCensus().listeners;

        marketVolumeStats.toggleColumnMenu(panel);
        vi.advanceTimersByTime(1);
        document.body.click();

        expect(panel.querySelector('.mwi-volume-stats-menu')).toBeNull();
        expect(getCleanupRegistryCensus().listeners).toBe(before);
    });
});

describe('phone stats placement', () => {
    test('uses a bounded normal-flow host, then restores the desktop card and cleans up', () => {
        const media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true });
        const area = document.createElement('div');
        area.className = 'MarketplacePanel_infoContainer__phone';
        const card = document.createElement('div');
        card.className = 'MarketplacePanel_currentItem__phone';
        area.append(card);
        document.body.append(area);
        area.getBoundingClientRect = () => ({ left: 36 });
        const panel = marketVolumeStats.attachPanel(card);
        const host = document.querySelector('.mwi-volume-stats-mobile-host');
        expect(host.nextElementSibling).toBe(area);
        expect(host.contains(panel)).toBe(true);
        expect(card.contains(panel)).toBe(false);
        expect(host.style.maxWidth).toBe(`${window.innerWidth - 44}px`);
        expect(document.getElementById('mwi-market-mobile-layout').textContent).toContain('overflow-x: auto');
        media.mockReturnValue({ matches: false });
        window.dispatchEvent(new Event('resize'));
        expect(panel.parentElement).toBe(card);
        expect(document.querySelector('.mwi-volume-stats-mobile-host')).toBeNull();
        marketVolumeStats.disable();
        expect(panel.isConnected).toBe(false);
        expect(document.getElementById('mwi-market-mobile-layout')).toBeNull();
        expect(marketVolumeStats.fitResizeCleanup).toBe(false);
        media.mockRestore();
    });

    test('the scrolling table is a tab stop only while on the phone layout', () => {
        const media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true });
        const area = document.createElement('div');
        area.className = 'MarketplacePanel_infoContainer__phone';
        const card = document.createElement('div');
        card.className = 'MarketplacePanel_currentItem__phone';
        area.append(card);
        document.body.append(area);
        area.getBoundingClientRect = () => ({ left: 36 });
        const panel = marketVolumeStats.attachPanel(card);
        panel.innerHTML = '<div class="mwi-volume-stats-table-scroll" role="region"></div>';
        marketVolumeStats.placePanel(panel);
        const scroller = panel.querySelector('.mwi-volume-stats-table-scroll');
        expect(scroller.getAttribute('tabindex')).toBe('0');
        media.mockReturnValue({ matches: false });
        marketVolumeStats.placePanel(panel);
        expect(scroller.hasAttribute('tabindex')).toBe(false);
        marketVolumeStats.disable();
        media.mockRestore();
    });
});

describe('clearing the button row above the card', () => {
    const rect = (left, top, width, height) => ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
    });

    // The card sits at y=100, so the pinned table starts at y=80 and the row above ends at y=94.
    // The table is 300x113 from x=400; the order book starts at y=195.
    let proto;
    let layout;

    const stub = () => {
        proto = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this.classList.contains('mwi-volume-stats')) {
                // Follows the inline offset and scale, so a pass measuring a shifted table would show
                const top = 100 + parseFloat(this.style.top || '0');
                const scale = Number(/scale\((.+)\)/.exec(this.style.transform)?.[1] ?? 1);
                return rect(400, top, 300 * scale, layout.panelHeight * scale);
            }
            return this.testRect ? this.testRect() : rect(0, 0, 0, 0);
        });
    };

    const place = (element, ...box) => {
        element.testRect = () => rect(...box);
        return element;
    };

    function buildMarket() {
        document.body.innerHTML = `
            <div class="MarketplacePanel_marketListings__a">
                <div class="MarketplacePanel_marketNavButtonContainer__a"><div class="spacer"></div></div>
                <div class="MarketplacePanel_infoContainer__a">
                    <div class="MarketplacePanel_currentItem__abc"><svg><use href="#coin"></use></svg></div>
                </div>
                <div class="MarketplacePanel_orderBooksContainer__a"></div>
            </div>`;
        const use = document.querySelector('use');
        Object.defineProperty(use, 'href', { value: { baseVal: '#coin' } });
        const row = document.querySelector('[class*="marketNavButtonContainer"]');
        place(row, 0, 60, 900, 34);
        place(row.querySelector('.spacer'), 0, 60, 900, 34);
        place(document.querySelector('[class*="orderBooksContainer"]'), 0, 195, 900, 400);
        return row;
    }

    function addChip(row, left, width, text = 'short') {
        const chip = document.createElement('div');
        chip.textContent = text;
        place(chip, left, 62, width, 30);
        row.appendChild(chip);
        return chip;
    }

    async function open() {
        const card = document.querySelector('.MarketplacePanel_currentItem__abc');
        await marketVolumeStats.initialize();
        marketVolumeStats.currentKey = '/items/coin:0';
        await marketVolumeStats.fetchAndRender(card, '/items/coin', 0, '/items/coin:0', false);
        await vi.advanceTimersByTimeAsync(500);
        return document.querySelector('.mwi-volume-stats');
    }

    const settle = () => vi.advanceTimersByTimeAsync(200);

    beforeEach(() => {
        vi.useFakeTimers();
        layout = { panelHeight: 113 };
        historyApi.rows = [{ a: 110, b: 90, p: 100, v: 10, time: Math.floor(Date.now() / 1000) - 3600 }];
        stub();
    });

    afterEach(() => {
        marketVolumeStats.disable();
        proto.mockRestore();
        vi.useRealTimers();
    });

    test('starts below the row, and fits above the order book, when something in the row is under it', async () => {
        const row = buildMarket();
        addChip(row, 500, 300);
        const panel = await open();

        // Row ends at 94, so the table starts at 96: 16 px lower; 195 - 2 - 96 = 97 px of its 113 fit
        expect(panel.style.top).toBe('-4px');
        expect(panel.style.transform).toBe('scale(0.858)');
        expect(panel.style.transformOrigin).toBe('top left');
    });

    test('stays where it was when nothing visible in the row reaches it', async () => {
        const row = buildMarket();
        addChip(row, 100, 200);
        addChip(row, 500, 300).style.visibility = 'hidden';
        const panel = await open();

        // The full-width row and its empty spacer do not count
        expect(panel.style.top).toBe('-20px');
        expect(panel.style.transform).toBe('');
    });

    test("counts Toolasha's own items in the row, and ignores zero-size ones", async () => {
        const row = buildMarket();
        addChip(row, 500, 0);
        const panel = await open();
        expect(panel.style.top).toBe('-20px');

        const ours = addChip(row, 500, 200, 'Last: Buy 5');
        ours.className = 'mwi-trade-history';
        await settle();
        expect(panel.style.top).toBe('-4px');
    });

    test('moves when a chip grows over it later, holds there, and moves back when it leaves', async () => {
        const row = buildMarket();
        const chip = addChip(row, 100, 200);
        const panel = await open();
        expect(panel.style.top).toBe('-20px');

        place(chip, 100, 62, 500, 30);
        chip.textContent = 'a much longer state';
        await settle();
        expect(panel.style.top).toBe('-4px');

        // A second pass over the same page must not move it back
        chip.textContent = 'a much longer state still';
        await settle();
        expect(panel.style.top).toBe('-4px');
        expect(panel.style.transform).toBe('scale(0.858)');

        chip.remove();
        await settle();
        expect(panel.style.top).toBe('-20px');
        expect(panel.style.transform).toBe('');
    });

    test('notices a button row that is replaced', async () => {
        const row = buildMarket();
        const panel = await open();
        const next = row.cloneNode(false);
        place(next, 0, 60, 900, 34);
        row.replaceWith(next);
        await settle();
        addChip(next, 500, 300);
        await settle();
        expect(panel.style.top).toBe('-4px');
    });

    test('fits above an order book that arrives after the table', async () => {
        const row = buildMarket();
        addChip(row, 500, 300);
        const book = document.querySelector('[class*="orderBooksContainer"]');
        book.remove();
        const panel = await open();
        expect(panel.style.top).toBe('-4px');
        expect(panel.style.transform).toBe('');

        document.querySelector('[class*="marketListings"]').appendChild(book);
        marketVolumeStats.update();
        await settle();
        expect(panel.style.transform).toBe('scale(0.858)');
    });

    test('takes the smaller of the Buy button scale and the height scale', async () => {
        const row = buildMarket();
        addChip(row, 500, 100);
        const buttons = document.createElement('div');
        buttons.className = 'MarketplacePanel_newListingButtonsContainer__a';
        const buy = document.createElement('button');
        buttons.appendChild(buy);
        document.querySelector('[class*="infoContainer"]').appendChild(buttons);
        // 200 of 300 px before the Buy button: 0.667, under the 0.858 the height needs
        place(buy, 608, 150, 100, 30);
        const panel = await open();

        expect(panel.style.top).toBe('-4px');
        expect(panel.style.transform).toBe('scale(0.667)');
        expect(isVolumeStatsCompact()).toBe(true);
    });

    test('a height-only scale leaves the Ask/Bid counts at full size', async () => {
        const row = buildMarket();
        addChip(row, 500, 300);
        const panel = await open();

        expect(panel.style.transform).toBe('scale(0.858)');
        expect(isVolumeStatsCompact()).toBe(false);
    });

    test('never shrinks below the readable minimum for height', async () => {
        const row = buildMarket();
        addChip(row, 500, 300);
        layout.panelHeight = 400;
        const panel = await open();
        expect(panel.style.transform).toBe('scale(0.550)');
    });

    test('a status line under the row is moved clear too', async () => {
        const row = buildMarket();
        addChip(row, 500, 300);
        historyApi.rows = null;
        layout.panelHeight = 20;
        const panel = await open();
        expect(panelText()).toContain('could not reach');
        expect(panel.style.top).toBe('-4px');
        expect(panel.style.transform).toBe('');
    });

    test('the phone layout is left alone', async () => {
        const media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true });
        const row = buildMarket();
        addChip(row, 500, 300);
        const panel = await open();

        expect(document.querySelector('.mwi-volume-stats-mobile-host').contains(panel)).toBe(true);
        expect(panel.style.top).toBe('-20px');
        expect(panel.style.transform).toBe('');
        media.mockRestore();
    });

    test('disable() stops watching the row and drops a queued re-fit', async () => {
        const row = buildMarket();
        await open();
        addChip(row, 500, 300);
        await Promise.resolve();
        expect(marketVolumeStats.fitTimer).not.toBeNull();
        const fit = vi.spyOn(marketVolumeStats, 'fitPanel');

        marketVolumeStats.disable();
        addChip(row, 500, 300);
        await settle();

        expect(marketVolumeStats.rowObserver).toBeNull();
        expect(marketVolumeStats.fitTimer).toBeNull();
        expect(fit).not.toHaveBeenCalled();
        fit.mockRestore();
    });
});
