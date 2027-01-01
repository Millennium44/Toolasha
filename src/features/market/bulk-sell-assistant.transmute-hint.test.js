/**
 * @vitest-environment happy-dom
 *
 * The strip's "Transmuting beats selling" hint and the Skip that leaves the item unsold.
 *
 * The figure itself is the tooltip's (see transmute-beats-selling.test.js); here it is a fixture, and what is
 * under test is what the strip does with it: shows it for the step it belongs to, leaves selling at one click,
 * lets the real Skip button move on without sending anything, and names the skipped items when the run ends.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    settings: {},
    /** hrid -> gain per hour; absent = selling wins */
    gains: {},
    navigations: [],
    items: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        setSetting: () => {},
        getSettingValue: (_key, fallback) => fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char',
        getInitClientData: () => ({ itemDetailMap: {} }),
        get characterItems() {
            return world.items;
        },
        isItemLocked: () => false,
        isItemFavorite: () => false,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, register: () => () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        get: async (_k, _s, fallback = null) => fallback,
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
    default: {
        clickInstantActionButton: () => new Promise(() => {}),
        clickListingButton: () => new Promise(() => {}),
        findQuantityInput: () => null,
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (hrid) => world.navigations.push(hrid),
    insertTabInOrder: (container, tab) => container?.appendChild(tab),
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: () => ({ start: () => {}, stop: () => {} }),
}));
vi.mock('../../utils/server-notices.js', () => ({ SALE_REFUSAL_KEYS: [], onServerNotice: () => () => {} }));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));
vi.mock('./alchemy-hour-bound.js', async (importOriginal) => ({
    ...(await importOriginal()),
    measureItem: async (hrid) => world.measure?.(hrid) ?? false,
}));
vi.mock('./transmute-beats-selling.js', () => ({
    alchemyBeatsSelling: (hrid) =>
        world.gains[hrid]
            ? { gainPerHour: world.gains[hrid], actionType: world.actionOf?.[hrid] ?? 'transmute' }
            : null,
    heldCopiesGainText: () => '',
    alchemyBeatsSellingText: (gain, action) =>
        `${action === 'coinify' ? 'Coinifying' : 'Transmuting'} beats selling: +${gain}/hr over your gold rate`,
}));

const { default: bulkSell } = await import('./bulk-sell-assistant.js');
const CHIP = 'mwi-bulk-sell-chip';

const step = (slug, enhancementLevel = 0) => ({
    itemHrid: `/items/${slug}`,
    enhancementLevel,
    count: 3,
    name: slug,
});

/** A run parked on step 0, the way the sell modal is when the strip offers Confirm */
const parkAt = (entries, state = 'awaiting_confirm') => {
    bulkSell.queue = entries;
    bulkSell.index = 0;
    bulkSell.current = entries[0];
    bulkSell.decision = { insta: true, price: 500, avgPrice: 500, reason: 'queue ok' };
    bulkSell.state = state;
    bulkSell._buildPanel();
    bulkSell._render();
};
const main = () => bulkSell.chip.querySelector(`.${CHIP}-main`);
const skip = () => bulkSell.chip.querySelector(`.${CHIP}-skip`);
const detail = () => bulkSell.chip.querySelector(`.${CHIP}-detail`);

beforeEach(() => {
    vi.useFakeTimers();
    document.body.textContent = '';
    world.settings = { market_bulkSellAssistant: true, market_bulkSellTransmuteHint: true };
    world.gains = {};
    world.navigations = [];
    world.items = ['cheese', 'milk', 'egg'].map((slug) => ({
        itemHrid: `/items/${slug}`,
        count: 3,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
    }));
    bulkSell.chip = null;
    bulkSell.keptToTransmute = [];
    bulkSell._transmuteHintMemo = null;
    bulkSell.statusNote = '';
    bulkSell.statusDetail = '';
});

afterEach(() => {
    bulkSell._stop('');
    bulkSell._removePanel();
    vi.useRealTimers();
});

describe('the transmute hint on the strip', () => {
    test('a step whose item transmutes for more shows the line, held open, with Confirm still one click', () => {
        world.gains['/items/cheese'] = '1.2M';
        parkAt([step('cheese'), step('milk')]);

        expect(detail().textContent).toContain('Transmuting beats selling: +1.2M/hr over your gold rate');
        expect(detail().style.display).not.toBe('none');
        expect(main().disabled).toBe(false);
        expect(main().textContent).toContain('Confirm');
        expect(skip().style.visibility).toBe('visible');
        expect(skip().title).toMatch(/unsold/);
    });

    test('also while the step is still being checked', () => {
        world.gains['/items/cheese'] = '5K';
        parkAt([step('cheese')], 'preparing');
        expect(detail().textContent).toContain('+5K/hr');
    });

    test('a step where selling wins shows no hint and an ordinary Skip title', () => {
        world.gains['/items/cheese'] = '1.2M';
        parkAt([step('milk'), step('cheese')]);
        expect(detail().textContent).not.toContain('Transmuting beats selling');
        expect(skip().title).toBe('Close the modal and skip this item');
    });

    test('an enhanced stack never shows it', () => {
        world.gains['/items/cheese'] = '1.2M';
        parkAt([step('cheese', 2)]);
        expect(detail().textContent).not.toContain('Transmuting beats selling');
    });

    test('the setting off hides it', () => {
        world.settings.market_bulkSellTransmuteHint = false;
        world.gains['/items/cheese'] = '1.2M';
        parkAt([step('cheese')]);
        expect(detail().textContent).not.toContain('Transmuting beats selling');
    });
});

describe('Skip on a hinted step', () => {
    test('the real Skip button leaves the item unsold, sends nothing and advances', () => {
        world.gains['/items/cheese'] = '1.2M';
        parkAt([step('cheese'), step('milk')]);

        skip().click();
        expect(bulkSell.keptToTransmute).toEqual(['cheese']);
        expect(bulkSell.index).toBe(1);
        // The next step opens by the strip's own timer, which is the walk's usual advance, not a sale
        vi.advanceTimersByTime(700);
        expect(world.navigations).toEqual(['/items/milk']);
    });

    test('the end summary names the items kept to transmute, and only those', () => {
        world.gains['/items/cheese'] = '1.2M';
        world.gains['/items/egg'] = '300K';
        parkAt([step('cheese'), step('milk'), step('egg')]);

        skip().click();
        vi.advanceTimersByTime(700);
        // milk: a plain skip of an item without the hint
        bulkSell.state = 'awaiting_confirm';
        bulkSell.decision = { insta: true, price: 500, avgPrice: 500, reason: 'queue ok' };
        skip().click();
        vi.advanceTimersByTime(700);
        bulkSell.state = 'awaiting_confirm';
        bulkSell.decision = { insta: true, price: 500, avgPrice: 500, reason: 'queue ok' };
        skip().click();
        vi.advanceTimersByTime(700);

        expect(bulkSell.state).toBe('done');
        expect(bulkSell.statusDetail).toContain('Kept for alchemy: cheese, egg');
        expect(bulkSell.statusDetail).not.toContain('milk');
        expect(detail().textContent).toContain('Kept for alchemy: cheese, egg');
    });

    test('the strip is drawn again once the hinted item has a measured volume', async () => {
        world.gains['/items/cheese'] = '1.2M';
        const asked = [];
        world.measure = (hrid) => {
            asked.push(hrid);
            if (asked.length > 1) return false;
            world.gains['/items/cheese'] = '40K';
            return true;
        };
        parkAt([step('cheese')]);
        await vi.advanceTimersByTimeAsync(0);
        expect(asked[0]).toBe('/items/cheese');
        expect(detail().textContent).toContain('+40K/hr');
        world.measure = undefined;
    });

    test('a skip with the setting off is not listed', () => {
        world.gains['/items/cheese'] = '1.2M';
        parkAt([step('cheese')]);
        world.settings.market_bulkSellTransmuteHint = false;
        bulkSell._transmuteHintMemo = null;
        skip().click();
        expect(bulkSell.keptToTransmute).toEqual([]);
    });
});
