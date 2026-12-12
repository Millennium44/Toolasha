/**
 * @vitest-environment happy-dom
 *
 * The rule boxes on the Bulk Sell chip. A cleared box reads as '' and Number('') is 0, and 0 turns a
 * rule off, so clearing one used to switch it off without the player typing a 0.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const saved = vi.hoisted(() => ({ values: {}, writes: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        setSetting: (key, value) => {
            saved.values[key] = value;
            saved.writes.push([key, value]);
        },
        getSettingValue: (key, fallback) => (key in saved.values ? saved.values[key] : fallback),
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
    default: { get: async (_key, _store, fallback = null) => fallback, set: async () => true, setJSON: async () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 100, bid: 90 }) } }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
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
        document.body.innerHTML = '<div id="mwi-bulk-sell-chip"><div class="mwi-bulk-sell-chip-rules"></div></div>';
        bulkSell.chip = document.getElementById('mwi-bulk-sell-chip');
        bulkSell.rulesOpen = true;
        bulkSell._renderRules();
        box = bulkSell.chip.querySelectorAll('.mwi-bulk-sell-chip-rules input[type="number"]')[2];
    });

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
});
