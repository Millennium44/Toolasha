/**
 * @vitest-environment happy-dom
 *
 * The queue alchemy walk takes exactly what the renderer draws in the tab: the renderer's own layout pass and
 * `shownTabEntries` run on one fixture for every combination of an earlier tab open or collapsed and the
 * "Items visible in topmost tab only" setting.
 */

import { describe, test, expect, vi } from 'vitest';

const game = vi.hoisted(() => ({ settings: {}, inventory: [], initClientData: {} }));
vi.mock('../../../core/config.js', () => ({
    default: { getSetting: (key) => game.settings[key], getSettingValue: (_k, fallback = null) => fallback },
}));
vi.mock('../../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../../core/data-manager.js', () => ({
    default: { getInitClientData: () => game.initClientData, getInventory: () => game.inventory },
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
    transmuteQueueWalk: () => null,
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { shownTabEntries } = await import('./custom-tabs-data.js');

const names = { '/items/cheese': 'Cheese', '/items/plum': 'Plum', '/items/book': 'Book', '/items/leaf': 'Leaf' };

function tile(hrid) {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__abc';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-label', names[hrid]);
    el.appendChild(svg);
    el.dataset.hrid = hrid;
    return el;
}

const tabOf = (id, items, open, children = []) => ({ id, name: id, color: null, open, items, children });

/** Run the renderer's layout pass and read which tab ended up holding each item's tile */
function renderedBy(config, topTabPriority) {
    game.settings.inventoryTabs_topTabPriority = topTabPriority;
    const tiles = new Map();
    const tileMap = new Map();
    for (const hrid of Object.keys(names)) {
        const el = tile(hrid);
        tiles.set(hrid, el);
        tileMap.set(hrid, [el]);
    }
    const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
        _config: config,
        _assignedHrids: new Set(),
        _allClaimedHrids: new Set(),
        _injectedEls: [],
        _headerTotals: [],
        _setupTileDrag: () => {},
    });
    ui._injectAccordionHeaders(document.createElement('div'), config.tabs, 0, tileMap, 0);
    const drawnIn = (tabId) => [...tiles].filter(([, el]) => el.dataset.toolashaTabId === tabId).map(([hrid]) => hrid);
    return drawnIn;
}

const fixture = (earlierOpen, childOpen = true) => ({
    tabs: [
        tabOf('a', ['/items/cheese', '/items/plum'], earlierOpen, [tabOf('a1', ['/items/leaf'], childOpen)]),
        tabOf('b', ['/items/plum', '/items/book', '/items/cheese', '/items/leaf'], true),
    ],
});

describe('walk and renderer agree', () => {
    for (const earlierOpen of [true, false]) {
        for (const priority of [true, false]) {
            test(`earlier tab ${earlierOpen ? 'open' : 'collapsed'}, topmost-tab setting ${priority ? 'on' : 'off'}`, () => {
                const config = fixture(earlierOpen);
                const drawnIn = renderedBy(config, priority);
                const target = config.tabs[1];
                const walked = shownTabEntries(config, target, { topTabPriority: priority });
                // The renderer draws in the tab's own order only after a price sort; compare as sets, then the walk's order
                expect(new Set(walked)).toEqual(new Set(drawnIn('b')));
                expect(walked).toEqual(target.items.filter((hrid) => walked.includes(hrid)));
            });
        }
    }

    test('what a collapsed earlier tab releases (setting off) is exactly what the target draws', () => {
        const config = fixture(false);
        expect(shownTabEntries(config, config.tabs[1], { topTabPriority: false })).toEqual([
            '/items/plum',
            '/items/book',
            '/items/cheese',
        ]);
        // Its hidden child keeps its item either way
        expect(shownTabEntries(config, config.tabs[1], { topTabPriority: true })).toEqual(['/items/book']);
    });

    test('a tab a collapsed parent hides draws nothing', () => {
        const config = fixture(false);
        expect(shownTabEntries(config, config.tabs[0].children[0], { topTabPriority: true })).toEqual([]);
    });
});
