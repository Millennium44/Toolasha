/**
 * @vitest-environment happy-dom
 *
 * The "Queue alchemy" button on a custom tab's header: drawn only for a tab holding an item the transmute queue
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
        getCurrentCharacterId: () => 'c1',
        getInventory: () => state.inventory,
        getItemDetails: (hrid) =>
            ({
                '/items/crystal_shard': {
                    name: 'Crystal Shard',
                    alchemyDetail: { transmuteDropTable: [{ itemHrid: '/items/star_gem', dropRate: 1 }] },
                },
                '/items/cheese': { name: 'Cheese', alchemyDetail: {} },
                '/items/plum': {
                    name: 'Plum',
                    alchemyDetail: { transmuteDropTable: [{ itemHrid: '/items/star_gem', dropRate: 1 }] },
                },
                '/items/book': {
                    name: 'Book',
                    alchemyDetail: { transmuteDropTable: [{ itemHrid: '/items/star_gem', dropRate: 1 }] },
                },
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

const { default: CustomTabsUI, PANEL_CSS } = await import('./custom-tabs-ui.js');
const { setRules } = await import('./custom-tabs-rules.js');
const { addTab, setTabTransmuteButton, findTab, shownTabEntries } = await import('./custom-tabs-data.js');

const INV = '/item_locations/inventory';
const drawnBy = (config) => Object.assign(Object.create(CustomTabsUI.prototype), { _config: config });
const button = (tab) => CustomTabsUI.prototype._transmuteButton.call(drawnBy(), tab);

beforeEach(() => {
    state.inventory = ['crystal_shard', 'plum', 'book'].map((n) => ({
        itemHrid: `/items/${n}`,
        itemLocationHrid: INV,
        enhancementLevel: 0,
        count: 4,
    }));
    state.walk = { start: vi.fn(() => ({ started: true, message: '' })) };
});

describe('Queue alchemy header button', () => {
    test('a tab with a held transmutable item gets the button; one without does not', () => {
        expect(button({ name: 'T', transmuteButton: true, items: ['/items/crystal_shard'] })?.textContent).toBe(
            'Queue alchemy'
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
        expect(state.walk.start).toHaveBeenCalledWith({
            tabName: 'Transmute',
            entries: tab.items,
            allows: expect.any(Function),
        });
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
        expect(button(tabOf())?.textContent).toBe('Queue alchemy');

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

    describe('only the items the tab draws', () => {
        const config = {
            version: 1,
            tabs: [
                { id: 'a', name: 'A', open: true, items: ['/items/cheese', '/items/plum'], children: [] },
                {
                    id: 'tx',
                    name: 'TX',
                    transmuteButton: true,
                    items: ['/items/plum', '/items/book', '/items/cheese', '/items/crystal_shard'],
                    children: [],
                },
            ],
        };

        test('an item an earlier tab shows is left out of the walk, in the render order, and of the count', () => {
            const tx = config.tabs[1];
            const el = CustomTabsUI.prototype._transmuteButton.call(drawnBy(config), tx);
            expect(el).not.toBeNull();
            el.click();
            expect(state.walk.start).toHaveBeenCalledWith({
                tabName: 'TX',
                entries: ['/items/book', '/items/crystal_shard'],
                allows: expect.any(Function),
                elsewhere: expect.arrayContaining([{ entry: '/items/cheese', tabName: config.tabs[0].name }]),
            });
            expect(shownTabEntries(config, tx)).toEqual(['/items/book', '/items/crystal_shard']);
        });

        test('a tab whose items an earlier tab claims entirely has no button', () => {
            const only = { ...config, tabs: [config.tabs[0], { ...config.tabs[1], items: ['/items/plum'] }] };
            expect(CustomTabsUI.prototype._transmuteButton.call(drawnBy(only), only.tabs[1])).toBeNull();
        });

        test('a tab filled by a rule names the tab, by hand or by rule, that shows what its rule names', () => {
            const tab = (id, extra) => ({ id, name: id.toUpperCase(), open: true, items: [], children: [], ...extra });
            const ruled = {
                version: 1,
                tabs: [
                    tab('hand', { items: ['/items/plum'] }),
                    tab('first', { rule: 'one' }),
                    // The stored items of a rule tab are not what it holds
                    tab('tx', { rule: 'two', transmuteButton: true, items: ['/items/cheese'] }),
                ],
            };
            const rule = (id, ...names) => ({ id, label: id, glyph: '', items: names.map((n) => `/items/${n}`) });
            setRules('c1', [rule('one', 'book'), rule('two', 'plum', 'book', 'crystal_shard')]);
            CustomTabsUI.prototype._transmuteButton.call(drawnBy(ruled), ruled.tabs[2]).click();
            setRules('c1', null);
            expect(state.walk.start.mock.calls[0][0]).toMatchObject({
                entries: ['/items/crystal_shard'],
                elsewhere: [
                    { entry: '/items/plum', tabName: 'HAND' },
                    { entry: '/items/book', tabName: 'FIRST' },
                ],
            });
        });

        test('the first tab keeps everything, line breaks dropped', () => {
            const first = { ...config.tabs[0], items: ['/items/cheese', '__linebreak__', '/items/plum'] };
            expect(shownTabEntries(config, first)).toEqual(['/items/cheese', '/items/plum']);
        });
    });

    describe('the header layout', () => {
        const rule = (selector) => {
            const match = PANEL_CSS.match(new RegExp(`${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`));
            return match ? match[1] : '';
        };

        test('the edit icons take no room until hover, so the figures sit at the right edge', () => {
            const base = rule('.toolasha-ct-section-actions');
            expect(base).toContain('display: none');
            expect(base).not.toContain('visibility');
            expect(rule('.toolasha-ct-section-header:hover .toolasha-ct-section-actions')).toContain('display: flex');
        });

        test('a touchscreen always shows the edit icons', () => {
            const touch = PANEL_CSS.slice(PANEL_CSS.indexOf('@media (pointer: coarse)'));
            expect(touch).toMatch(/\.toolasha-ct-section-actions \{ display: flex; \}/);
        });

        test('the button sits right after the arrow, outside the count and value group', () => {
            const container = document.createElement('div');
            const tab = {
                id: 'tx',
                name: 'TX',
                open: false,
                transmuteButton: true,
                items: ['/items/crystal_shard'],
                children: [],
            };
            const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
                _config: { version: 1, tabs: [tab] },
                _injectedEls: [],
                _headerTotals: [],
            });
            ui._injectSectionHeader(container, tab, 0, new Map(), 0);
            const header = container.querySelector('.toolasha-ct-section-header');
            const el = header.querySelector('.toolasha-ct-transmute-btn');
            expect(el.previousElementSibling.className).toBe('toolasha-ct-chevron');
            expect(el.nextElementSibling.className).toBe('toolasha-ct-section-name');
            expect(header.querySelector('.toolasha-ct-section-right .toolasha-ct-transmute-btn')).toBeNull();
        });
    });
});
