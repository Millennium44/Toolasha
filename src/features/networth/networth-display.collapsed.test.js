/**
 * @vitest-environment happy-dom
 *
 * A collapsed net worth panel is not rebuilt on every pass: only its header line is rewritten, and the
 * breakdown is built from the newest figures the moment it is opened. The figures shown are the same.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ values: {} }));
const popup = vi.hoisted(() => ({ opened: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_ACCENT: '#5b8def',
        COLOR_TEXT_SECONDARY: '#999',
        getSetting: (key) => settings.values[key] ?? false,
        getSettingValue: () => null,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => null, getItemDetails: () => null },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('./networth-history-chart.js', () => ({
    default: { toggleModal: () => {} },
    CHART_BUTTON_ID: 'mwi-networth-chart-btn',
}));
vi.mock('./gold-sources-panel.js', () => ({
    default: { toggleModal: () => {}, closeModal: () => {} },
    BUTTON_ID: 'mwi-gold-sources-btn',
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { isInitialized: false, calculateExpectedValue: () => null, calculateFirmContainerValue: () => null },
}));
vi.mock('../../utils/dungeon-keys.js', () => ({ DUNGEON_CHEST_CHEST_KEYS: {} }));
vi.mock('../../utils/key-cost.js', () => ({ getKeyCostInfo: () => ({ unitCost: 0, estimated: false }) }));
vi.mock('./networth-exclusion-popup.js', () => ({
    default: {
        open: (data) => {
            popup.opened.push(data);
        },
    },
}));
vi.mock('./networth-exclusions.js', () => ({ removeExclusion: async () => {} }));

const { networthInventoryDisplay: display } = await import('./networth-display.js');

/**
 * Net worth data holding one inventory category of one item.
 * @param {number} total - Total net worth
 * @param {number} count - Count of the item held
 * @returns {Object} networthData
 */
function data(total, count) {
    const item = { name: 'Egg', itemHrid: '/items/egg', count, value: count * 10 };
    return {
        totalNetworth: total,
        coins: 0,
        excluded: { total: 0, items: [] },
        currentAssets: {
            total,
            equipped: { value: 0, breakdown: [] },
            inventory: {
                value: total,
                breakdown: [item],
                byCategory: { Loot: { totalValue: total, items: [item] } },
            },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            total: 0,
            houses: { totalCost: 0, breakdown: [] },
            abilities: { totalCost: 0, equippedCost: 0, breakdown: [], equippedBreakdown: [], otherBreakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
            guildShrines: undefined,
        },
    };
}

beforeEach(() => {
    vi.restoreAllMocks();
    settings.values = {};
    popup.opened = [];
    document.body.innerHTML = '';
    const container = document.createElement('div');
    document.body.appendChild(container);
    display.container = container;
    display.currentData = null;
    display.deferredData = null;
    display.renderedButtonsKey = null;
});

describe('collapsed panel', () => {
    test('rewrites only the header line and builds nothing else', () => {
        display.update(data(1000, 100));
        const details = display.container.querySelector('#mwi-networth-details');
        const buildSpy = vi.spyOn(display, 'renderInventoryBreakdown');

        display.update(data(2500, 250));

        expect(buildSpy).not.toHaveBeenCalled();
        // The same node, not a rebuilt one
        expect(display.container.querySelector('#mwi-networth-details')).toBe(details);
        expect(display.container.querySelector('#mwi-networth-toggle').textContent).toContain('2.50K');
    });

    test('opening it shows the newest figures, in rows and in labels', () => {
        display.update(data(1000, 100));
        display.update(data(2500, 250));

        display.container.querySelector('#mwi-networth-toggle').click();

        const details = display.container.querySelector('#mwi-networth-details');
        expect(details.style.display).toBe('block');
        expect(display.container.querySelector('#mwi-networth-toggle').textContent).toBe('- Net Worth: 2.50K');
        expect(display.container.textContent).toContain('Inventory value: 2.50K');
        expect(display.container.textContent).toContain('Egg x250');
        expect(display.container.textContent).not.toContain('Egg x100');

        // And it closes again like any toggle
        display.container.querySelector('#mwi-networth-toggle').click();
        expect(display.container.querySelector('#mwi-networth-details').style.display).toBe('none');
        expect(display.container.querySelector('#mwi-networth-toggle').textContent).toBe('+ Net Worth: 2.50K');
    });

    test('an open panel is still rebuilt on every pass', () => {
        display.update(data(1000, 100));
        display.container.querySelector('#mwi-networth-toggle').click();
        const buildSpy = vi.spyOn(display, 'renderInventoryBreakdown');

        display.update(data(2500, 250));

        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(display.container.textContent).toContain('Egg x250');
    });

    test('a change to a header button setting redraws the whole panel', () => {
        display.update(data(1000, 100));
        expect(display.container.querySelector('#mwi-networth-chart-btn')).toBeNull();

        settings.values.networth_historyChart = true;
        display.update(data(1000, 100));

        expect(display.container.querySelector('#mwi-networth-chart-btn')).not.toBeNull();
    });

    test('the exclusions button opens with the newest figures, not the ones drawn last', () => {
        const first = data(1000, 100);
        const newest = data(2500, 250);
        display.update(first);
        display.update(newest);

        display.container.querySelector('#mwi-networth-exclusions-btn').click();

        expect(popup.opened).toEqual([newest]);
    });
});

describe('a redraw keeps open sections open', () => {
    test('the guild shrines list stays open when new figures arrive', () => {
        const withShrines = (total) => {
            const next = data(total, 100);
            next.fixedAssets.total = 500;
            next.fixedAssets.guildShrines = {
                totalCost: 500,
                tokens: 0,
                breakdown: [{ hrid: '/guild_buffs/wisdom', name: 'Wisdom', level: 1, cost: 500 }],
            };
            return next;
        };
        display.update(withShrines(1000));
        for (const id of ['mwi-networth-toggle', 'mwi-fixed-assets-toggle', 'mwi-guild-shrines-toggle']) {
            display.container.querySelector(`#${id}`).click();
        }

        display.update(withShrines(2000));

        expect(display.container.querySelector('#mwi-guild-shrines-breakdown').style.display).toBe('block');
        expect(display.container.querySelector('#mwi-guild-shrines-toggle').textContent.trim()).toMatch(/^- /);
    });
});
