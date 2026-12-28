/** R4a scenes: the inventory panels */
import {
    CHARACTER_ID,
    command,
    DAY_MS,
    family,
    inventoryPage,
    TILES,
    itemRow,
    LONG_ITEM_NAME,
    LONGEST_KNOWN_ITEM,
    press,
    rest,
    SCENE_NOW,
} from './helpers-a.js';

const charm = (hrid, level = 0) => itemRow(901001, hrid, 1, { level, location: 'charm' });

const charms = family(
    {
        folder: 'inventory',
        panel: 'inventory/charm-value-row.js',
        name: 'charms',
        root: '#toolasha-charmPanel-panel',
        open: command('Charms'),
    },
    {
        empty: { marks: ['No charm equipped'], minText: 60 },
        normal: {
            marks: ['Milking (Advanced)'],
            minText: 100,
            inputs: { addItems: [charm('/items/advanced_milking_charm')] },
        },
        huge: {
            marks: ['21.00%', 'Milking (Advanced)'],
            minText: 100,
            open: async (open) => {
                await command('Charms')(open);
                await open.run(() => {
                    const head = [...document.querySelectorAll('#toolasha-charmPanel-panel *')].findLast((el) =>
                        el.textContent.trim().startsWith('▶ Charm Downgrades')
                    );
                    head?.click();
                });
                await rest(open);
            },
            inputs: { addItems: [charm('/items/advanced_milking_charm', 20)] },
        },
        long: {
            marks: ['Cheesesmithing (Grandmaster)'],
            minText: 100,
            inputs: { addItems: [charm(LONGEST_KNOWN_ITEM)] },
        },
    }
);

const dungeonShop = family(
    {
        folder: 'inventory',
        panel: 'inventory/dungeon-shop-planner.js',
        name: 'dungeon-shop',
        root: '#toolasha-dungeon-shop-planner-panel',
        open: command('Dungeon token spend plan'),
    },
    {
        empty: { marks: ['0 Chimerical Tokens held', 'Chimerical Token (0)'], minText: 150 },
        normal: { marks: ['40 Chimerical Tokens held'], minText: 150 },
        huge: { marks: ['9,999,999,999,898 Chimerical Tokens held'], minText: 150 },
    }
);

const equipmentWatch = family(
    {
        folder: 'inventory',
        panel: 'inventory/equipment-savings-row.js',
        name: 'equipment-watch',
        root: '#toolasha-equipmentWatch-panel',
        open: command('Equipment Watch'),
    },
    {
        empty: { marks: ['No income data', 'Feet: Empty'], minText: 150 },
        normal: { marks: ['12,345,678', 'Cheese Boots +5'], minText: 150 },
        huge: { marks: ['10,000,000,000,000'], minText: 150 },
        long: { marks: [LONG_ITEM_NAME], minText: 150, inputs: { addItems: [charm(LONGEST_KNOWN_ITEM)] } },
    }
);

const scrolls = (count) => [
    itemRow(901010, '/items/seal_of_gathering', count),
    itemRow(901011, '/items/seal_of_wisdom', 3),
];

const scrollPlanner = family(
    {
        folder: 'inventory',
        panel: 'inventory/scroll-planner/scroll-planner.js',
        name: 'scroll-planner',
        root: '.toolasha-scroll-planner-modal > *',
        open: command('Scroll Planner'),
    },
    {
        empty: { marks: ['Scroll Of Gathering Owned: 0', 'Total: 0'], minText: 200 },
        normal: { marks: ['Scroll Of Gathering Owned: 7'], minText: 200, inputs: { addItems: scrolls(7) } },
        huge: { marks: ['Scroll Of Gathering Owned: 10'], minText: 200, inputs: { addItems: scrolls(1e13) } },
    }
);

/** A chest opened, as the server reports it */
const opened = (count, gained) => ({
    type: 'loot_opened',
    openedItem: { itemHrid: '/items/chimerical_chest', count },
    gainedItems: gained.map(([itemHrid, many]) => ({ itemHrid, count: many, enhancementLevel: 0 })),
});

const treasure = family(
    {
        folder: 'inventory',
        panel: 'inventory/treasure-tracker.js',
        name: 'treasure',
        root: '#toolasha-treasure-panel',
        open: async (open) => {
            await rest(open);
            await command('Treasure Tracker')(open);
        },
    },
    {
        empty: { marks: ['Nothing opened yet'], minText: 150 },
        normal: {
            marks: ['3 chests opened'],
            minText: 150,
            inputs: {
                messages: [
                    opened(3, [
                        ['/items/coin', 4_000_000],
                        ['/items/chimerical_essence', 900],
                    ]),
                ],
                settings: { treasureTracker_popup: false },
            },
        },
        huge: {
            marks: ['1000000000 chests opened', '2.01Q'],
            minText: 150,
            inputs: {
                messages: [
                    opened(1e9, [
                        ['/items/coin', 1e13],
                        ['/items/chimerical_essence', 1e13],
                    ]),
                ],
                settings: { treasureTracker_popup: false },
            },
        },
        // What came out is listed under the chest's own row, by icon: a long name is never drawn, so no `long` state
    }
);

const watched = (rows) => ({
    settings: {
        [`watchlist_${CHARACTER_ID}`]: {
            // The row `addToWatchlist` writes: the level is left out at +0, and stands in the name above it
            entries: rows.map(([hrid, name, level = 0]) => ({
                hrid,
                name,
                source: null,
                ...(level > 0 ? { enhancementLevel: level } : {}),
                addedAt: SCENE_NOW - DAY_MS,
            })),
            zones: {},
            chests: {},
            sortBy: 'value',
            direction: 'desc',
        },
    },
});

const watchlist = family(
    {
        folder: 'inventory',
        panel: 'inventory/watchlist.js',
        name: 'watchlist',
        root: '#toolasha-watchlist-panel',
        open: command('Watchlist'),
        read: 'labels',
    },
    {
        empty: { marks: ['Nothing tracked yet'], minText: 80 },
        normal: {
            marks: ['2 / 2', 'Cheese Sword +10', '47,139 at ask'],
            minText: 100,
            inputs: {
                records: watched([
                    ['/items/milk', 'Milk'],
                    ['/items/cheese_sword', 'Cheese Sword +10', 10],
                ]),
            },
        },
        huge: {
            marks: ['1 / 1', '100000000000.0Q ask', 'Milk'],
            minText: 100,
            inputs: { records: watched([['/items/milk', 'Milk']]) },
        },
        long: {
            marks: ['1 / 1', LONG_ITEM_NAME],
            minText: 100,
            inputs: { records: watched([[LONGEST_KNOWN_ITEM, LONG_ITEM_NAME]]) },
        },
    }
);

const tabs = (list) => ({
    settings: {
        [`${CHARACTER_ID}_inventoryTabs_config`]: {
            version: 1,
            selectedTabId: null,
            tabs: list.map(([name, items], i) => ({
                id: `lab-tab-${i}`,
                name,
                color: null,
                open: true,
                items,
                children: [],
                updatedAt: SCENE_NOW - DAY_MS,
            })),
        },
    },
});

/** Its button is added beside the game's Inventory tab; the panel is the inventory with the player's own headings */
const openCustom = async (open) => {
    await rest(open, 1500);
    await press(open, '.toolasha-inv-tab, [data-mwi-toolasha-inv-strip] [role="tab"]');
    await rest(open, 1000);
};

const customTabs = family(
    {
        folder: 'inventory',
        panel: 'inventory/custom-tabs/custom-tabs-ui.js',
        name: 'custom-tabs',
        root: '.GamePage_characterManagementPanel__lab',
        standing: true,
        inputs: { body: inventoryPage(TILES) },
        open: openCustom,
    },
    {
        empty: { marks: ['No custom tabs yet'], minText: 40 },
        normal: {
            marks: ['Fixture Dairy', 'Fixture Gear'],
            minText: 40,
            inputs: {
                records: tabs([
                    ['Fixture Dairy', ['/items/milk', '/items/cheese']],
                    ['Fixture Gear', ['/items/cheese_sword']],
                ]),
            },
        },
        huge: {
            marks: ['Fixture Dairy', '980.00Q'],
            minText: 40,
            inputs: { records: tabs([['Fixture Dairy', ['/items/milk', '/items/cheese']]]) },
        },
        long: {
            marks: ['MWMWMWMWMWMWMWMWMWMW'],
            minText: 40,
            inputs: { records: tabs([['MWMWMWMWMWMWMWMWMWMW', ['/items/milk', '/items/cheese_sword']]]) },
        },
    }
);

export default [
    ...charms,
    ...customTabs,
    ...dungeonShop,
    ...equipmentWatch,
    ...scrollPlanner,
    ...treasure,
    ...watchlist,
];
