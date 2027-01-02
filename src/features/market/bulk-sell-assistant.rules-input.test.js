/**
 * @vitest-environment happy-dom
 *
 * The rule boxes on the Bulk Sell chip. A cleared box reads as '' and Number('') is 0, and 0 turns a
 * rule off, so clearing one used to switch it off without the player typing a 0.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const saved = vi.hoisted(() => ({ values: {}, writes: [], listeners: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        setSetting: (key, value) => {
            saved.values[key] = value;
            saved.writes.push([key, value]);
        },
        getSettingValue: (key, fallback) => (key in saved.values ? saved.values[key] : fallback),
        onSettingChange: (key, callback) => {
            const entry = { key, callback };
            saved.listeners.push(entry);
            return () => {
                saved.listeners = saved.listeners.filter((l) => l !== entry);
            };
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getInitClientData: () => ({ itemDetailMap: {} }),
        characterItems: [],
        isItemLocked: () => false,
        isItemFavorite: () => false,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {} },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        setJSON: async () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 100, bid: 90 }) } }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
    marksOf: () => [],
    picksShown: () => true,
}));
vi.mock('./marketplace-shortcuts.js', () => ({
    default: { clickInstantActionButton: () => new Promise(() => {}), clickListingButton: () => new Promise(() => {}) },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {}, insertTabInOrder: () => {} }));
vi.mock('../../utils/server-notices.js', () => ({ SALE_REFUSAL_KEYS: [], onServerNotice: () => () => {} }));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));

const bulkSell = (await import('./bulk-sell-assistant.js')).default;

describe('bulk sell rule boxes', () => {
    let box;

    beforeEach(() => {
        saved.values = { market_bulkSellQueueDays: 2 };
        saved.writes = [];
        saved.listeners = [];
        document.body.innerHTML = '<div id="mwi-bulk-sell-chip"><div class="mwi-bulk-sell-chip-rules"></div></div>';
        bulkSell.chip = document.getElementById('mwi-bulk-sell-chip');
        bulkSell.rulesOpen = true;
        bulkSell._renderRules();
        box = ruleBox('market_bulkSellQueueDays');
    });

    const ruleBox = (key) => bulkSell.chip.querySelector(`.mwi-bulk-sell-chip-rules input[data-rule="${key}"]`);
    /** A setting changed somewhere else: saved, then every listener told */
    const changeElsewhere = (key, value) => {
        saved.values[key] = value;
        for (const l of [...saved.listeners]) if (l.key === key) l.callback();
    };
    const type = (input, text) => {
        input.value = text;
        input.dispatchEvent(new Event('change'));
    };

    test('a cleared box keeps the rule and shows its value again', () => {
        box.value = '';
        box.dispatchEvent(new Event('change'));
        expect(saved.writes).toEqual([]);
        expect(box.value).toBe('2');
    });

    test('a typed 0 still turns the rule off', () => {
        box.value = '0';
        box.dispatchEvent(new Event('change'));
        expect(saved.writes).toEqual([['market_bulkSellQueueDays', 0]]);
    });

    test.each([
        ['1m', 1000000],
        ['500k', 500000],
        ['1.5b', 1500000000],
        ['2,500,000', 2500000],
        ['0', 0],
    ])('the minimum value box reads %s as %i', (typed, coins) => {
        const min = ruleBox('market_bulkSellMinListingValue');
        type(min, typed);
        expect(saved.writes).toEqual([['market_bulkSellMinListingValue', coins]]);
        expect(min.value).toBe(String(coins));
    });

    test.each(['abc', '1x', '-5', '', '1m2', '1..5k'])(
        'the minimum value box refuses %j and keeps the saved value',
        (typed) => {
            saved.values.market_bulkSellMinListingValue = 750000;
            const min = ruleBox('market_bulkSellMinListingValue');
            min.value = '750000';
            type(min, typed);
            expect(saved.writes).toEqual([]);
            expect(saved.values.market_bulkSellMinListingValue).toBe(750000);
            expect(min.value).toBe('750000');
        }
    );

    test('the listing-earnings box takes shorthand too, and a count box does not', () => {
        type(ruleBox('market_bulkSellMinPatientPremium'), '2k');
        type(ruleBox('market_bulkSellQueueDays'), '2k');
        expect(saved.writes).toEqual([['market_bulkSellMinPatientPremium', 2000]]);
    });

    test('a change made elsewhere shows in the box, but not over what is being typed', () => {
        const min = ruleBox('market_bulkSellMinListingValue');
        changeElsewhere('market_bulkSellMinListingValue', 3000000);
        expect(min.value).toBe('3000000');

        min.focus();
        min.value = '1.';
        changeElsewhere('market_bulkSellMinListingValue', 4000000);
        expect(min.value).toBe('1.');
        // Leaving the box without a valid edit shows the saved value again
        min.blur();
        expect(min.value).toBe('4000000');
    });

    test('closing the panel or turning the feature off stops the watching', () => {
        expect(saved.listeners.length).toBeGreaterThan(0);
        // Drawn again: the old boxes' listeners are gone, one set remains
        const count = saved.listeners.length;
        bulkSell._renderRules();
        expect(saved.listeners.length).toBe(count);
        bulkSell._removePanel();
        expect(saved.listeners).toEqual([]);
        document.body.innerHTML = '<div id="mwi-bulk-sell-chip"><div class="mwi-bulk-sell-chip-rules"></div></div>';
        bulkSell.chip = document.getElementById('mwi-bulk-sell-chip');
        bulkSell._renderRules();
        expect(saved.listeners.length).toBe(count);
        // The strip itself is not built here, so the run's own stop is stubbed out
        vi.spyOn(bulkSell, '_stop').mockImplementation(() => {});
        bulkSell.cleanup();
        expect(saved.listeners).toEqual([]);
    });
});

describe('the strip across a rebuild', () => {
    afterEach(() => {
        bulkSell._removePanel();
        bulkSell.panelPosition = null;
        vi.useRealTimers();
    });

    test('dragged, it comes back where it was left after the market was closed', () => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
        bulkSell.chip = null;
        bulkSell.panelPosition = { left: 40, top: 50 };
        bulkSell._buildPanel();
        vi.runOnlyPendingTimers();
        const element = bulkSell.chip;
        element.getBoundingClientRect = () => ({
            left: parseFloat(element.style.left),
            top: parseFloat(element.style.top),
        });
        const press = (type, target, x, y) =>
            target.dispatchEvent(new PointerEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true }));
        press('pointerdown', element, 45, 55);
        press('pointermove', document, 205, 125);
        press('pointerup', document, 205, 125);
        expect([element.style.left, element.style.top]).toEqual(['200px', '120px']);

        bulkSell._removePanel();
        bulkSell._buildPanel();
        vi.runOnlyPendingTimers();
        expect(bulkSell.chip).not.toBe(element);
        expect([bulkSell.chip.style.left, bulkSell.chip.style.top]).toEqual(['200px', '120px']);

        // The strip taken down no longer follows the window; the one on the page does
        element.style.left = '5000px';
        bulkSell.chip.style.left = '5000px';
        window.dispatchEvent(new Event('resize'));
        expect(element.style.left).toBe('5000px');
        expect(bulkSell.chip.style.left).not.toBe('5000px');
    });
});
