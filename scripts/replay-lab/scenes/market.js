/** R4a scenes: the market panels */
import {
    command,
    DAY_MS,
    family,
    iso,
    listing,
    LONG_ITEM_NAME,
    LONGEST_KNOWN_ITEM,
    press,
    remount,
    rest,
    SCENE_NOW,
    type,
} from './helpers-a.js';

const LONG_LISTINGS = [
    listing(1, { itemHrid: LONGEST_KNOWN_ITEM, enhancementLevel: 20, price: 9_999_999 }),
    listing(2, { itemHrid: LONGEST_KNOWN_ITEM, isSell: false, filledQuantity: 4, orderQuantity: 100 }),
];

/** A listing placed and then filled, as the server reports it twice */
const filled = (n, { itemHrid, price, quantity }) => {
    const row = listing(n, { itemHrid, price, orderQuantity: quantity, createdTimestamp: iso(SCENE_NOW - DAY_MS) });
    const done = {
        ...row,
        status: '/market_listing_status/filled',
        filledQuantity: quantity,
        unclaimedCoinCount: quantity * price,
    };
    return [
        { type: 'market_listings_updated', endMarketListings: [row] },
        { type: 'market_listings_updated', endMarketListings: [done] },
    ];
};

/** Type a name, then press the suggestion that reads exactly so */
const pick = (query, name) => async (open) => {
    await command('Item Finder')(open);
    await type(open, '#toolasha-item-finder-panel input[type="text"]', query);
    await open.run((wanted) => {
        const panel = document.querySelector('#toolasha-item-finder-panel');
        [...panel.querySelectorAll('div, span')].findLast((el) => el.textContent.trim() === wanted)?.click();
    }, name);
    await rest(open, 1500);
};

const itemFinder = family(
    {
        folder: 'market',
        panel: 'market/item-finder.js',
        name: 'item-finder',
        root: '#toolasha-item-finder-panel',
    },
    {
        empty: {
            marks: ['Search for an item to see every way to get it'],
            minText: 80,
            open: command('Item Finder'),
        },
        normal: { marks: ['Recompute', 'Cheese'], minText: 150, open: pick('Cheese', 'Cheese') },
        huge: { marks: ['Recompute', '10.0T'], minText: 150, open: pick('Milk', 'Milk') },
        long: {
            marks: ['Recompute', LONG_ITEM_NAME],
            minText: 100,
            open: pick('Grandmaster Cheesesmithing', LONG_ITEM_NAME),
        },
    }
);

const history = family(
    {
        folder: 'market',
        panel: 'market/market-history-viewer.js',
        name: 'history',
        root: '.mwi-market-history-modal > *',
        open: command('Market History'),
    },
    {
        empty: { marks: ['Total: 0 listings'], minText: 150 },
        normal: {
            marks: ['Total: 4 listings', 'Cheese Sword +10'],
            minText: 300,
            steps: [
                {
                    name: 'item filter open',
                    run: async (open) => {
                        await open.run(() => {
                            const dots = [...document.querySelectorAll('.mwi-market-history-modal th button')];
                            dots[1]?.click();
                        });
                        await rest(open);
                    },
                    expect: {
                        root: 'body > div:has(input[placeholder="Search items..."])',
                        minText: 5,
                        marks: ['Cheese Brush'],
                    },
                },
            ],
        },
        huge: { marks: ['10,000,000,000,000'], minText: 300 },
        long: { marks: [LONG_ITEM_NAME], minText: 250, inputs: { login: { myMarketListings: LONG_LISTINGS } } },
    }
);

const overbid = family(
    {
        folder: 'market',
        panel: 'market/overbid-panel.js',
        name: 'overbid',
        root: '#toolasha-overbidPanel-panel',
        standing: true,
        inputs: { settings: { market_overbidPanel: true } },
        // It opens by itself when a listing is beaten; the command would then close it
        open: async (open) => {
            const there = await open.run(() => Boolean(document.querySelector('#toolasha-overbidPanel-panel')));
            if (!there) await command('Overbid table')(open);
        },
    },
    {
        empty: { marks: ['Nothing is undercut or outbid'], minText: 40 },
        normal: { marks: ['Overbid price', 'Cheese Buy'], minText: 60 },
        huge: { marks: ['10.0T'], minText: 60 },
        long: { marks: [LONG_ITEM_NAME], minText: 60, inputs: { login: { myMarketListings: LONG_LISTINGS } } },
    }
);

const stale = family(
    {
        folder: 'market',
        panel: 'market/stale-capital-view.js',
        name: 'stale-capital',
        root: '.mwi-stale-capital-modal > *',
        open: command('Stale Capital'),
    },
    {
        empty: { marks: ['No open sell listings.'], minText: 100 },
        normal: { marks: ['6.4K tied up in 2 sell listings'], minText: 200 },
        huge: { marks: ['100000000000.0Q'], minText: 200 },
        long: { marks: [LONG_ITEM_NAME], minText: 200, inputs: { login: { myMarketListings: LONG_LISTINGS } } },
    }
);

const ledger = family(
    {
        folder: 'market',
        panel: 'market/trade-ledger-view.js',
        name: 'trade-ledger',
        root: '.mwi-trade-ledger-modal > *',
        open: command('Trade Ledger', 1500),
    },
    {
        empty: { marks: ['No fills recorded yet'], minText: 100 },
        normal: {
            marks: ['Cheese', '5.6K net'],
            minText: 150,
            inputs: { messages: filled(31, { itemHrid: '/items/cheese', price: 584, quantity: 10 }) },
        },
        huge: {
            marks: ['9600.0Q net'],
            minText: 150,
            inputs: { messages: filled(31, { itemHrid: '/items/cheese', price: 1e13, quantity: 1e6 }) },
        },
        long: {
            marks: [LONG_ITEM_NAME],
            minText: 150,
            inputs: { messages: filled(31, { itemHrid: LONGEST_KNOWN_ITEM, price: 584, quantity: 10 }) },
        },
    }
);

const philo = family(
    {
        folder: 'market',
        panel: 'market/philo-calculator.js',
        name: 'philo',
        root: '[data-toolasha-surface="modal"] > *',
        open: command('Philo Gamba', 2000),
    },
    {
        // Huge and long markets leave only the same unpriced capes in the table, so neither can be told apart
        normal: { marks: ["Philosopher's Stone Calculator", 'Sunstone'], minText: 500 },
    }
);

/** The game's item menu, as much of it as the script reads */
const menu = (name) => async (open) => {
    await open.run((item) => {
        const box = document.createElement('div');
        box.className = 'Item_actionMenu__lab';
        box.style.cssText = 'position:fixed; left:12px; top:140px; width:240px; padding:8px; background:#2a2b45;';
        const title = box.appendChild(document.createElement('div'));
        title.className = 'Item_name__lab';
        title.textContent = item;
        const view = box.appendChild(document.createElement('button'));
        view.className = 'Button_button__lab';
        view.textContent = 'View Marketplace';
        document.body.appendChild(box);
    }, name);
    await rest(open);
    await press(open, '.mwi-marketplace-dropdown-toggle');
};

const shortcuts = family(
    {
        folder: 'market',
        panel: 'market/marketplace-shortcuts.js',
        name: 'shortcuts',
        root: '.mwi-marketplace-dropdown-panel',
    },
    {
        normal: { marks: ['Sell Now', 'New Buy Listing'], minText: 30, open: menu('Cheese') },
    }
);

/** The marketplace with one item open, as far as the script reads it */
const MARKET_PAGE =
    '<div class="MarketplacePanel_marketplacePanel__lab" style="width:420px;margin:12px">' +
    '<div class="MarketplacePanel_marketItems__lab">Items</div>' +
    '<div class="MarketplacePanel_currentItem__lab"><div>' +
    '<svg aria-label="Milk" width="40" height="40"><use href="/static/media/items_sprite.svg#milk"></use></svg></div></div>' +
    '<div class="MarketplacePanel_orderBooksContainer__lab">Order book</div>' +
    '<div class="MarketplacePanel_newListingButtonsContainer__lab"></div></div>';

const priceHistory = family(
    {
        folder: 'market',
        panel: 'market/mooket/index.js',
        name: 'price-history',
        root: '#mwi-market-history-panel',
        inputs: { settings: { market_pooledHistory: true }, body: MARKET_PAGE },
        // The panel follows the marketplace: it is up only while one with an item open is on the page
        open: async (open) => {
            await remount('[class*="MarketplacePanel_marketplacePanel"]')(open);
            await command('Price History')(open);
            await rest(open, 2500);
        },
    },
    {
        // The pool is a third party the page refuses, so the only state is the one that says it could not be asked
        empty: { marks: ['price-history server is busy'], minText: 40 },
    }
);

export default [...itemFinder, ...history, ...overbid, ...stale, ...ledger, ...philo, ...shortcuts, ...priceHistory];
