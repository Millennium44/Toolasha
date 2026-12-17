/**
 * @vitest-environment happy-dom
 *
 * The "Queue transmutes" button on a custom tab's header: drawn only for a tab holding an item the transmute queue
 * walk can take, it starts the walk (reached through the bundle bridge) without opening or closing the tab.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ inventory: [], walk: null }));

vi.mock('../../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback = null) => fallback },
}));
vi.mock('../../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({}),
        getInventory: () => state.inventory,
        getItemDetails: (hrid) =>
            ({
                '/items/crystal_shard': {
                    name: 'Crystal Shard',
                    alchemyDetail: { transmuteDropTable: [{ itemHrid: '/items/star_gem', dropRate: 1 }] },
                },
                '/items/cheese': { name: 'Cheese', alchemyDetail: {} },
            })[hrid] || null,
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: {} }));
vi.mock('../inventory-badge-manager.js', () => ({ default: {} }));
vi.mock('../../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
    transmuteQueueWalk: () => state.walk,
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { addTab, setTabTransmuteButton, findTab } = await import('./custom-tabs-data.js');

const INV = '/item_locations/inventory';
const button = (tab) => CustomTabsUI.prototype._transmuteButton.call({}, tab);

beforeEach(() => {
    state.inventory = [{ itemHrid: '/items/crystal_shard', itemLocationHrid: INV, enhancementLevel: 0, count: 4 }];
    state.walk = { start: vi.fn(() => ({ started: true, message: '' })) };
});

describe('Queue transmutes header button', () => {
    test('a tab with a held transmutable item gets the button; one without does not', () => {
        expect(button({ name: 'T', transmuteButton: true, items: ['/items/crystal_shard'] })?.textContent).toBe(
            'Queue transmutes'
        );
        expect(button({ name: 'C', transmuteButton: true, items: ['/items/cheese'] })).toBeNull();
        expect(button({ name: 'E', transmuteButton: true, items: ['/items/crystal_shard+2'] })).toBeNull();
        state.inventory = [];
        expect(button({ name: 'T', transmuteButton: true, items: ['/items/crystal_shard'] })).toBeNull();
    });

    test('no walk in the page (the actions bundle absent) draws no button', () => {
        state.walk = null;
        expect(button({ name: 'T', transmuteButton: true, items: ['/items/crystal_shard'] })).toBeNull();
    });

    test('a press starts the walk on the tab items and does not reach the header', () => {
        const tab = { name: 'Transmute', transmuteButton: true, items: ['/items/cheese', '/items/crystal_shard'] };
        const header = document.createElement('div');
        const toggled = vi.fn();
        header.addEventListener('click', toggled);
        const el = button(tab);
        header.appendChild(el);
        el.click();
        expect(state.walk.start).toHaveBeenCalledWith({ tabName: 'Transmute', entries: tab.items });
        expect(toggled).not.toHaveBeenCalled();
    });

    test('a walk that cannot start and draws nothing says why on the button', () => {
        state.walk.start = vi.fn(() => ({ started: false, message: 'Finish or stop the crafting walk first.' }));
        const el = button({ name: 'T', transmuteButton: true, items: ['/items/crystal_shard'] });
        el.click();
        expect(el.textContent).toBe('Finish or stop the crafting walk first.');
    });

    test('the option is off for a new tab and for an older record without the field; on shows it, off removes it', () => {
        const added = addTab({ tabs: [] }, null, 'Transmute');
        const id = added.tabId;
        let config = added.config;
        config = { ...config, tabs: [{ ...config.tabs[0], items: ['/items/crystal_shard'] }] };
        const tabOf = () => findTab(config, id).tab;
        expect(Object.hasOwn(tabOf(), 'transmuteButton')).toBe(false);
        expect(button(tabOf())).toBeNull();

        config = setTabTransmuteButton(config, id, true);
        expect(tabOf().transmuteButton).toBe(true);
        expect(button(tabOf())?.textContent).toBe('Queue transmutes');

        config = setTabTransmuteButton(config, id, false);
        expect(Object.hasOwn(tabOf(), 'transmuteButton')).toBe(false);
        expect(button(tabOf())).toBeNull();

        // A record an older build wrote: name, color, items, children, stamps and nothing else
        const older = {
            id: 'old',
            name: 'Old',
            color: null,
            open: true,
            items: ['/items/crystal_shard'],
            children: [],
        };
        expect(button(older)).toBeNull();
    });
});
