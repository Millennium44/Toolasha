/** @vitest-environment happy-dom */
import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_ACCENT: '#22c55e',
        COLOR_PROFIT: '#047857',
        COLOR_LOSS: '#f87171',
        Z_FLOATING_PANEL: 1100,
        getSettingValue: () => null,
        getSetting: () => false,
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: { get: vi.fn(async (key, store, fallback) => fallback), set: vi.fn() },
}));

const HOUR = 3_600_000;
const getHistory = vi.fn(() => []);
const getDetailSnapshot = vi.fn(() => ({ t: Date.now() - 24 * HOUR, items: {} }));
vi.mock('./networth-history.js', () => ({
    default: {
        getHistory,
        getDetailSnapshot,
        deleteSnapshot: async () => {},
    },
    GAP_THRESHOLD_MS: 2 * HOUR,
}));

const { default: chart } = await import('./networth-history-chart.js');

describe('the 24h breakdown beside a setting change', () => {
    const now = Date.now();
    const history = [
        { t: now - 24 * HOUR, total: 1_000_000, nonExcluded: 1_000_000 },
        {
            t: now - 5 * HOUR,
            total: 1_400_000,
            nonExcluded: 1_400_000,
            marker: {
                changes: [{ id: 'networth_includeLabyrinthTokens', from: false, to: true }],
                step: 400_000,
                stepCounted: 400_000,
                unseparated: [],
                raw: 400_000,
            },
        },
    ];

    test('a Setting change row takes the step back out so the rows sum to the headline', () => {
        getHistory.mockReturnValue(history);
        chart.networthFeature = {
            currentData: {
                totalNetworth: 1_450_000,
                coins: 0,
                excluded: { total: 0 },
                currentAssets: {
                    inventory: {
                        breakdown: [{ itemHrid: '/items/log', enhancementLevel: 0, count: 1, value: 450_000 }],
                    },
                    equipped: { breakdown: [] },
                    listings: { breakdown: [] },
                },
                fixedAssets: {
                    houses: { breakdown: [] },
                    abilities: { breakdown: [] },
                    abilityBooks: { breakdown: [] },
                },
            },
        };
        const container = document.createElement('div');
        chart.render24hBreakdown(container);
        expect(container.textContent).toContain('Setting change (left out of the headline)');
        // headline is +50K (1.45M - 1.0M - 0.4M); the row is the 400K taken back out
        expect(container.textContent).toContain('-400.00K');
    });
});

describe('the 24h breakdown of an item held both worn and in the bag', () => {
    /** The calculation with three spare swords in the bag beside the worn one, and 500 coins listed as a row */
    const currentData = () => ({
        totalNetworth: 4500,
        coins: 500,
        countedCoins: 500,
        excluded: { total: 0 },
        currentAssets: {
            inventory: {
                breakdown: [
                    { itemHrid: '/items/coin', enhancementLevel: 0, count: 500, value: 500, name: 'Coin' },
                    { itemHrid: '/items/sword', enhancementLevel: 5, count: 3, value: 3000, name: 'Sword +5' },
                ],
            },
            equipped: { breakdown: [{ itemHrid: '/items/sword', enhancementLevel: 5, value: 1000, name: 'Sword +5' }] },
            listings: { breakdown: [] },
        },
        fixedAssets: {
            houses: { breakdown: [] },
            abilities: { breakdown: [] },
            abilityBooks: { breakdown: [] },
        },
    });

    test('nothing changed reads as no change, not as the spares leaving', () => {
        getHistory.mockReturnValue([]);
        getDetailSnapshot.mockReturnValueOnce({
            t: Date.now() - 24 * HOUR,
            items: {
                '/items/coin:0': { count: 500, value: 500 },
                '/items/sword:5': { count: 4, value: 4000 },
            },
        });
        chart.networthFeature = { currentData: currentData() };
        const container = document.createElement('div');
        chart.render24hBreakdown(container);
        expect(container.textContent).toContain('No item-level changes in the last 24h');
    });
});

describe('the 24h breakdown of value no item row carries', () => {
    test('a shrine bought in the window is not reported as rounding', () => {
        const now = Date.now();
        getHistory.mockReturnValue([
            { t: now - 24 * HOUR, total: 1000 },
            { t: now - HOUR, total: 1000 },
        ]);
        getDetailSnapshot.mockReturnValueOnce({
            t: now - 24 * HOUR,
            items: { '/items/coin:0': { count: 1000, value: 1000 } },
        });
        // 400 coins became a 900-value shrine level: the coins have a row, the shrine has none
        chart.networthFeature = {
            currentData: {
                totalNetworth: 1500,
                coins: 600,
                countedCoins: 600,
                excluded: { total: 0 },
                currentAssets: {
                    inventory: { breakdown: [] },
                    equipped: { breakdown: [] },
                    listings: { breakdown: [] },
                },
                fixedAssets: {
                    houses: { breakdown: [] },
                    abilities: { breakdown: [] },
                    abilityBooks: { breakdown: [] },
                },
            },
        };
        const container = document.createElement('div');
        chart.render24hBreakdown(container);
        expect(container.textContent).toContain('Not itemized+900');
    });
});

/** A button at a known place; `scrollPage` moves it up and announces the scroll, as scrolling would */
function placeFollowAnchor(element, top = 100) {
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20 });
    return element;
}
function scrollFollowPage(element) {
    placeFollowAnchor(element, 60);
    document.dispatchEvent(new Event('scroll'));
}

describe('the 24h breakdown popout follows its toggle', () => {
    test('moves with a scroll, and not once closed', () => {
        const toggle = placeFollowAnchor(document.createElement('div'));
        toggle.id = 'mwi-nw-24h-toggle';
        document.body.appendChild(toggle);
        chart.toggle24hBreakdown();
        const popout = document.getElementById('mwi-nw-24h-breakdown');
        expect(popout.style.position).toBe('fixed');
        scrollFollowPage(toggle);
        expect(popout.style.top).toBe('84px');
        chart.toggle24hBreakdown();
        expect(popout.isConnected).toBe(false);
        placeFollowAnchor(toggle, 10);
        document.dispatchEvent(new Event('scroll'));
        expect(popout.style.top).toBe('84px');
        document.body.innerHTML = '';
    });
});
