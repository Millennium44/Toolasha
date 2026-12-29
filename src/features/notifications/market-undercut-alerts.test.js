/**
 * Tests for the market undercut alert.
 *
 * The comparison is between two things that are each re-read constantly — your
 * listings and a price cache — so the cases that matter are the ones where a
 * message would be *wrong*: a listing that is tied with the best price, an item
 * the cache knows nothing about, a figure too old to prove anything, and the
 * same undercut announced twice. The message itself is also under test, since
 * its honesty about the figure's age is a stated requirement of the feature.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { getSettingDefinition } from '../../core/settings-schema.js';
import marketAPI from '../../api/marketplace.js';
import marketHistoryAPI from '../market/mooket/market-history-api.js';

const NOW = new Date('2026-01-01T12:00:00Z').getTime();
const FILLED = '/market_listing_status/filled';

const game = vi.hoisted(() => ({
    settings: {},
    listings: [],
    itemNames: {},
    prices: {},
    pricePatchs: {},
    lastFetchTimestamp: 0,
    dmHandlers: {},
    priceListeners: [],
    notified: [],
    // `itemHrid:level` → history rows the mocked Mooket client returns
    mooketRows: {},
    // How a forced refresh behaves; default just re-notifies subscribers, as the
    // real fetch() does on success. Tests override this to reshape the snapshot.
    fetchImpl: null,
    // What the mocked notify() reports back; a test overrides this to simulate
    // a notice that reached no channel.
    notifyResult: { fired: true, channels: ['toast'] },
}));

const conn = vi.hoisted(() => ({ connected: true, handlers: new Map() }));
vi.mock('../../core/connection-state.js', () => ({
    default: {
        isConnected: () => conn.connected,
        on: (event, handler) => {
            if (!conn.handlers.has(event)) conn.handlers.set(event, []);
            conn.handlers.get(event).push(handler);
        },
        off: (event, handler) => {
            const list = conn.handlers.get(event) || [];
            const i = list.indexOf(handler);
            if (i > -1) list.splice(i, 1);
        },
    },
}));
/**
 * Flip the tab back online the way the real app does: connection-state emits 'reconnected' first, then
 * data-manager installs the login's listings and emits character_initialized
 */
const goOnline = (install = () => {}) => {
    conn.connected = true;
    for (const handler of [...(conn.handlers.get('reconnected') || [])]) handler({});
    install();
    game.dmHandlers.character_initialized?.({});
};
beforeEach(() => {
    conn.connected = true;
    conn.handlers.clear();
});

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback = false) => (key in game.settings ? game.settings[key] : fallback),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getMarketListings: () => game.listings.map((listing) => ({ ...listing })),
        getItemDetails: (hrid) => (game.itemNames[hrid] ? { name: game.itemNames[hrid] } : null),
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        CACHE_DURATION: 15 * 60 * 1000,
        get lastFetchTimestamp() {
            return game.lastFetchTimestamp;
        },
        get pricePatchs() {
            return game.pricePatchs;
        },
        getPrice: (itemHrid, enhancementLevel = 0) => game.prices[`${itemHrid}:${enhancementLevel}`] || null,
        on: (callback) => {
            game.priceListeners.push(callback);
        },
        off: (callback) => {
            game.priceListeners = game.priceListeners.filter((cb) => cb !== callback);
        },
        fetch: vi.fn((forceFetch) => game.fetchImpl(forceFetch)),
    },
}));
vi.mock('./notification-service.js', () => ({
    default: {
        notify: (key, message, options) => {
            game.notified.push({ key, message, options });
            return game.notifyResult;
        },
    },
}));
vi.mock('../market/mooket/market-history-api.js', () => ({
    default: {
        fetchHistory: async (itemHrid, enhancementLevel) => game.mooketRows[`${itemHrid}:${enhancementLevel}`] ?? null,
        currentSource: () => ({ key: 'mooket2', hasVolume: true }),
    },
}));

// A settable tradable band per `itemHrid:level`; absent = no band, pass-through
const bands = vi.hoisted(() => ({ byKey: {} }));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    clampToBand: (price, itemHrid, enhancementLevel = 0) => {
        const band = bands.byKey[`${itemHrid}:${enhancementLevel}`];
        if (typeof price !== 'number' || !band) return price ?? null;
        return Math.min(Math.max(price, band.min), band.max);
    },
}));

const { default: marketUndercutAlerts, MASTER_SETTING } = await import('./market-undercut-alerts.js');

/** An active sell listing of yours, unless overridden */
function listing(overrides = {}) {
    return {
        id: 1,
        itemHrid: '/items/cheese',
        enhancementLevel: 0,
        price: 280000,
        isSell: true,
        status: '/market_listing_status/active',
        ...overrides,
    };
}

/** Put a dated ask/bid pair in the mocked cache */
function setPrice(itemHrid, enhancementLevel, ask, bid, ageMs = 12 * 60 * 1000) {
    game.prices[`${itemHrid}:${enhancementLevel}`] = { ask, bid };
    game.lastFetchTimestamp = NOW - ageMs;
}

const check = () => game.dmHandlers.market_listings_updated();

describe('market undercut alerts', () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        game.settings = { [MASTER_SETTING]: true };
        game.listings = [];
        game.itemNames = { '/items/cheese': 'Cheese' };
        game.prices = {};
        game.pricePatchs = {};
        game.lastFetchTimestamp = 0;
        game.dmHandlers = {};
        game.priceListeners = [];
        game.notified = [];
        game.mooketRows = {};
        game.notifyResult = { fired: true, channels: ['toast'] };
        bands.byKey = {};
        // A forced refresh, by default, just re-notifies subscribers — the real
        // fetch() calls notifyListeners() on success. Runs synchronously so a
        // faked-timer tick fully re-runs the undercut check before returning.
        game.fetchImpl = async () => {
            game.priceListeners.forEach((cb) => cb());
        };
        marketAPI.fetch.mockClear();
        marketUndercutAlerts.disable();
        await marketUndercutAlerts.initialize();
    });

    afterEach(() => {
        marketUndercutAlerts.disable();
        vi.useRealTimers();
    });

    test('the master switch off wires nothing at all', async () => {
        marketUndercutAlerts.disable();
        game.settings[MASTER_SETTING] = false;
        await marketUndercutAlerts.initialize();

        expect(game.dmHandlers.market_listings_updated).toBeUndefined();
        expect(game.dmHandlers.character_switching).toBeUndefined();
        expect(game.priceListeners).toHaveLength(0);
    });

    test('an undercut sell listing is announced with both prices and the figure age', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);

        check();

        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toBe(
            'Cheese sell listing undercut: ask now 274K (as of ~12m ago), your listing 280K.'
        );
        expect(game.notified[0].options.title).toBe('Listing undercut');
    });

    test('a figure seconds old says so instead of claiming an age it does not have', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000, 30 * 1000);

        check();

        expect(game.notified[0].message).toContain('(as of just now)');
    });

    describe('a price in front of you that is your own order', () => {
        test('your cheaper sell listing of the same item is not a rival, and a real one at another level still is', () => {
            game.itemNames['/items/cheese'] = 'Cheese';
            game.listings = [
                listing({ id: 1, price: 920000 }),
                listing({ id: 2, price: 900000 }),
                listing({ id: 3, price: 900000 }),
                listing({ id: 4, enhancementLevel: 2, price: 500000 }),
            ];
            setPrice('/items/cheese', 0, 900000, 850000);
            setPrice('/items/cheese', 2, 450000, null);
            game.lastFetchTimestamp = NOW - 60 * 1000;

            check();

            expect(game.notified.map((n) => n.key)).toEqual(['market-undercut-4:1']);
            expect(game.notified[0].message).toContain('Cheese +2 sell listing undercut');
        });

        test('a lone ask above the band read back at the band top is not an undercut; a rival below it is', () => {
            bands.byKey['/items/cheese:0'] = { min: 40, max: 80 };
            game.listings = [listing({ id: 7, price: 100 })];
            // getPrice clamps the snapshot into the band: your own 100 ask reads back as 80
            setPrice('/items/cheese', 0, 80, 50);
            check();
            expect(game.notified).toHaveLength(0);

            setPrice('/items/cheese', 0, 75, 50);
            check();
            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('ask now 75');
        });

        test('a fresh raw Mooket ask at the band edge is a rival, not your own listing read back', async () => {
            bands.byKey['/items/cheese:0'] = { min: 40, max: 80 };
            game.settings.market_pooledHistory = true;
            game.listings = [listing({ id: 9, price: 100 })];
            // The game snapshot is too old to count; the pooled sighting is minutes old
            setPrice('/items/cheese', 0, 80, 50, 60 * 60 * 1000);
            game.mooketRows['/items/cheese:0'] = [{ a: 80, b: 50, time: (NOW - 2 * 60 * 1000) / 1000 }];
            await marketUndercutAlerts.refreshMooketObservations();
            check();
            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('ask now 80');
        });

        test('a figure from before your cheaper listing filled is that listing, not a rival', () => {
            game.listings = [listing({ id: 1, price: 100 }), listing({ id: 2, price: 95 })];
            // Read while your 95 was still the best ask
            setPrice('/items/cheese', 0, 95, 50, 5 * 60 * 1000);
            check();
            expect(game.notified).toHaveLength(0);

            // The 95 fills and leaves the board; the market figure has not moved since
            vi.setSystemTime(NOW + 60 * 1000);
            game.listings = [listing({ id: 1, price: 100 }), listing({ id: 2, price: 95, status: FILLED })];
            check();
            expect(game.notified).toHaveLength(0);

            // A figure read after it left is evidence again
            vi.setSystemTime(NOW + 3 * 60 * 1000);
            setPrice('/items/cheese', 0, 95, 50, -2 * 60 * 1000);
            check();
            expect(game.notified.map((n) => n.key)).toEqual(['market-undercut-1:1']);
        });

        test('cancelling and relisting higher is not undercut by your own old listing', async () => {
            game.settings.market_pooledHistory = true;
            game.listings = [listing({ id: 1, price: 100 })];
            game.mooketRows['/items/cheese:0'] = [{ a: 100, b: 50, time: (NOW - 4 * 60 * 1000) / 1000 }];
            await marketUndercutAlerts.refreshMooketObservations();
            check();

            vi.setSystemTime(NOW + 60 * 1000);
            game.listings = [listing({ id: 2, price: 110 })];
            check();
            expect(game.notified).toHaveLength(0);
        });

        test('a listing repriced in place is not undercut by its own old price', () => {
            game.listings = [listing({ id: 1, price: 95 })];
            setPrice('/items/cheese', 0, 95, 50, 5 * 60 * 1000);
            check();
            vi.setSystemTime(NOW + 60 * 1000);
            game.listings = [listing({ id: 1, price: 110 })];
            check();
            expect(game.notified).toHaveLength(0);
        });

        test('a buy order is not outbid by your own departed higher order', () => {
            game.listings = [
                listing({ id: 5, isSell: false, price: 50 }),
                listing({ id: 6, isSell: false, price: 60 }),
            ];
            setPrice('/items/cheese', 0, 70, 60, 5 * 60 * 1000);
            check();
            vi.setSystemTime(NOW + 60 * 1000);
            game.listings = [listing({ id: 5, isSell: false, price: 50 })];
            check();
            expect(game.notified).toHaveLength(0);
        });

        test('a departed listing at another price does not hide a real rival', () => {
            game.listings = [listing({ id: 1, price: 100 }), listing({ id: 2, price: 99 })];
            setPrice('/items/cheese', 0, 90, 50, 5 * 60 * 1000);
            check();
            game.notified = [];
            vi.setSystemTime(NOW + 60 * 1000);
            game.listings = [listing({ id: 1, price: 100 })];
            check();
            expect(game.notified.map((n) => n.key)).toEqual([]);
            // id 1 was already told about the 90 before id 2 left; a fresh listing is told again
            game.listings = [listing({ id: 3, price: 100 })];
            check();
            expect(game.notified.map((n) => n.key)).toEqual(['market-undercut-3:1']);
        });

        test('a buy order below the band read back at the band bottom is not outbid', () => {
            bands.byKey['/items/cheese:0'] = { min: 40, max: 80 };
            game.listings = [listing({ id: 8, isSell: false, price: 10 })];
            setPrice('/items/cheese', 0, 70, 40);
            check();
            expect(game.notified).toHaveLength(0);
        });
    });

    test('holding the best ask is not being undercut, tied or outright', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 280000, 270000);
        check();

        setPrice('/items/cheese', 0, 290000, 270000);
        check();

        expect(game.notified).toHaveLength(0);
    });

    test('an item with no cached market data is unknown, not undercut', () => {
        game.listings = [listing({ itemHrid: '/items/obscure_thing' })];

        check();

        expect(game.notified).toHaveLength(0);
    });

    test('a cached entry with no asks at all is also unknown', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, null, 270000);

        check();

        expect(game.notified).toHaveLength(0);
    });

    test('a figure older than the cache validity window fires nothing', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000, 20 * 60 * 1000);

        check();

        expect(game.notified).toHaveLength(0);
    });

    test('one undercut is one message however often the same state is re-read', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);

        check();
        check();
        check();

        expect(game.notified).toHaveLength(1);
    });

    test('the situation resolving re-arms the listing for the next undercut', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);
        check();

        // The undercutter sold out; your price is best again
        setPrice('/items/cheese', 0, 280000, 270000);
        check();

        setPrice('/items/cheese', 0, 273000, 270000);
        check();

        expect(game.notified).toHaveLength(2);
    });

    test('repricing the listing re-arms it, even while still beaten', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);
        check();

        game.listings = [listing({ price: 275000 })];
        check();

        expect(game.notified).toHaveLength(2);
        expect(game.notified[1].message).toContain('your listing 275K');
    });

    test('repricing gives the notification a fresh event key, so the real service cooldown cannot eat it', () => {
        // notify() is mocked here to always fire, so this cannot see the bug by
        // itself — the real NotificationService keys its ten-minute cooldown off
        // this exact string, and would have silently dropped a same-key repeat
        // fired seconds after the first. What this proves is the mechanism that
        // keeps that from happening: a reprice must not reuse the previous key.
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);
        check();

        game.listings = [listing({ price: 275000 })];
        check();

        expect(game.notified).toHaveLength(2);
        expect(game.notified[0].key).not.toBe(game.notified[1].key);
    });

    test('re-reading the same repriced listing keeps the same event key', () => {
        // Only a reprice should mint a new key — a redraw of the same price must
        // still collapse onto one key, or the real cooldown would never engage.
        game.listings = [listing({ price: 275000 })];
        setPrice('/items/cheese', 0, 274000, 270000);
        check();
        check();
        check();

        expect(game.notified).toHaveLength(1);
    });

    test('an undercut that reached no channel is retried on the next read, not lost until a reprice', () => {
        game.notifyResult = { fired: false, channels: [], reason: 'no channel available' };
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);

        check();
        expect(game.notified).toHaveLength(1);

        // Still undercut, still nothing delivered — the listing's armed bit
        // must not have been spent on a notice nobody saw
        check();
        expect(game.notified).toHaveLength(2);

        game.notifyResult = { fired: true, channels: ['toast'] };
        check();
        expect(game.notified).toHaveLength(3);

        // Delivered: further re-reads of the same state are the ordinary
        // one-message-per-undercut case again
        check();
        expect(game.notified).toHaveLength(3);
    });

    test('a buy order below the best bid is outbid', () => {
        game.listings = [listing({ isSell: false, price: 280000 })];
        setPrice('/items/cheese', 0, 320000, 300000);

        check();

        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toBe(
            'Cheese buy order outbid: bid now 300K (as of ~12m ago), your order 280K.'
        );
        expect(game.notified[0].options.title).toBe('Buy order outbid');
    });

    test('a buy order holding the best bid is silent', () => {
        game.listings = [listing({ isSell: false, price: 300000 })];
        setPrice('/items/cheese', 0, 320000, 300000);

        check();

        expect(game.notified).toHaveLength(0);
    });

    test('a listing that is no longer active has no price to defend', () => {
        game.listings = [listing({ status: '/market_listing_status/filled', unclaimedCoinCount: 100 })];
        setPrice('/items/cheese', 0, 274000, 270000);

        check();

        expect(game.notified).toHaveLength(0);
    });

    test('enhancement levels are separate markets, and named in the message', () => {
        game.listings = [listing({ itemHrid: '/items/cheese_sword', enhancementLevel: 5, price: 2000000 })];
        game.itemNames['/items/cheese_sword'] = 'Cheese Sword';
        setPrice('/items/cheese_sword', 5, 1800000, 1500000);
        // The +0 market being cheaper than your +5 listing proves nothing
        setPrice('/items/cheese_sword', 0, 100000, 90000);

        check();

        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toContain('Cheese Sword +5 sell listing undercut');
        expect(game.notified[0].message).toContain('ask now 1.80M');
    });

    test('an order-book patch fresher than the API snapshot dates the figure', () => {
        game.listings = [listing()];
        // API snapshot too old to count on its own...
        setPrice('/items/cheese', 0, 274000, 270000, 20 * 60 * 1000);
        // ...but an order book seen five minutes ago carries the same figure
        game.pricePatchs['/items/cheese:0'] = { a: 274000, b: 270000, timestamp: NOW - 5 * 60 * 1000 };

        check();

        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toContain('(as of ~5m ago)');
    });

    test('the event key carries the listing id, so each listing cools down on its own', () => {
        game.listings = [listing({ id: 7 }), listing({ id: 8, price: 281000 })];
        setPrice('/items/cheese', 0, 274000, 270000);

        check();

        expect(game.notified.map((entry) => entry.key)).toEqual(['market-undercut-7:1', 'market-undercut-8:1']);
    });

    test('a price update alone re-runs the comparison, without a market message', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);

        game.priceListeners.forEach((cb) => cb());

        expect(game.notified).toHaveLength(1);
    });

    test('the master switch is re-checked per look, not only at initialize', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);
        game.settings[MASTER_SETTING] = false;

        check();

        expect(game.notified).toHaveLength(0);
    });

    test('keeps listing states current with notifications off, so a recovered listing is re-armed', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);
        check();
        expect(game.notified).toHaveLength(1);

        // Notifications go off while the overbid table keeps this running; the listing becomes best again
        game.settings = { [MASTER_SETTING]: false, market_overbidPanel: true };
        setPrice('/items/cheese', 0, 290000, 270000);
        check();
        expect(game.notified).toHaveLength(1);

        // Notifications come back on and it is beaten again: that is a new undercut and is announced
        game.settings = { [MASTER_SETTING]: true };
        setPrice('/items/cheese', 0, 274000, 270000);
        check();
        expect(game.notified).toHaveLength(2);
    });

    test('a character switch tears the listeners down and forgets every listing', () => {
        game.listings = [listing()];
        setPrice('/items/cheese', 0, 274000, 270000);
        check();

        game.dmHandlers.character_switching();

        expect(game.dmHandlers.market_listings_updated).toBeUndefined();
        expect(game.priceListeners).toHaveLength(0);
        expect(marketUndercutAlerts.listingStates.size).toBe(0);
    });

    // The Mooket sighting is the other fresh source: the game snapshot is hourly
    // and usually too old to prove anything, so a minutes-old pooled sighting is
    // what lets the alert fire passively for an item the player never opened.
    describe('Mooket-backed freshness', () => {
        const POOLED = 'market_pooledHistory';

        test('gathers sightings for the overbid table with the notification off, and says nothing', async () => {
            marketUndercutAlerts.disable();
            game.settings = { [MASTER_SETTING]: false, market_overbidPanel: true, [POOLED]: true };
            game.listings = [listing()];
            game.mooketRows['/items/cheese:0'] = [{ a: 274000, b: 270000, time: NOW / 1000 }];

            await marketUndercutAlerts.initialize();
            await marketUndercutAlerts.refreshMooketObservations();

            expect(marketUndercutAlerts.sideObservation('/items/cheese', 0, true)).toMatchObject({ price: 274000 });
            check();
            expect(game.notified).toHaveLength(0);
        });

        test('a character switch discards pending sightings and stops queued lookups', async () => {
            game.settings[POOLED] = true;
            let resolveHistory;
            const pending = new Promise((resolve) => {
                resolveHistory = resolve;
            });
            game.listings = Array.from({ length: 6 }, (_, level) => listing({ id: level, enhancementLevel: level }));
            for (const entry of game.listings) game.mooketRows[`/items/cheese:${entry.enhancementLevel}`] = pending;
            const fetchSpy = vi.spyOn(marketHistoryAPI, 'fetchHistory');
            try {
                const refresh = marketUndercutAlerts.refreshMooketObservations();
                expect(fetchSpy).toHaveBeenCalledTimes(4);
                game.dmHandlers.character_switching();
                resolveHistory([{ a: 274000, b: 270000, time: NOW / 1000 }]);
                await refresh;

                expect(fetchSpy).toHaveBeenCalledTimes(4);
                expect(marketUndercutAlerts.mooketObservations.size).toBe(0);
                expect(marketUndercutAlerts.listingStates.size).toBe(0);
                expect(game.notified).toHaveLength(0);
            } finally {
                fetchSpy.mockRestore();
            }
        });

        test('an old completion cannot release the new session Mooket refresh lock', async () => {
            game.settings[POOLED] = true;
            game.listings = [listing()];
            let resolveOld;
            game.mooketRows['/items/cheese:0'] = new Promise((resolve) => {
                resolveOld = resolve;
            });
            const oldRefresh = marketUndercutAlerts.refreshMooketObservations();
            marketUndercutAlerts.disable();

            let resolveNew;
            game.mooketRows['/items/cheese:0'] = new Promise((resolve) => {
                resolveNew = resolve;
            });
            const newRefresh = marketUndercutAlerts.refreshMooketObservations();
            resolveOld([{ a: 274000, b: 270000, time: NOW / 1000 }]);
            await oldRefresh;

            expect(marketUndercutAlerts.mooketRefreshInFlight).toBe(true);
            expect(marketUndercutAlerts.mooketObservations.size).toBe(0);
            expect(game.notified).toHaveLength(0);

            resolveNew([{ a: 276000, b: 270000, time: NOW / 1000 }]);
            await newRefresh;
            expect(marketUndercutAlerts.mooketRefreshInFlight).toBe(false);
            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('ask now 276K');
        });

        /** A single history row the mocked pool returns, `ageMs` old */
        function mooketSighting(itemHrid, level, ask, bid, ageMs) {
            game.mooketRows[`${itemHrid}:${level}`] = [{ a: ask, b: bid, time: Math.floor((NOW - ageMs) / 1000) }];
        }

        test('an undercut the snapshot is too stale to prove is caught from a fresh sighting', async () => {
            game.settings[POOLED] = true;
            game.listings = [listing()]; // sell at 280K
            // The only snapshot figure is 20m old — older than the 15m window
            setPrice('/items/cheese', 0, 274000, 270000, 20 * 60 * 1000);
            check();
            expect(game.notified).toHaveLength(0);

            // The pool saw the same undercut three minutes ago
            mooketSighting('/items/cheese', 0, 274000, 270000, 3 * 60 * 1000);
            await marketUndercutAlerts.refreshMooketObservations();

            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('(as of ~3m ago)');
        });

        test('the pooled-history switch gates the lookups entirely', async () => {
            game.settings[POOLED] = false;
            game.listings = [listing()];
            setPrice('/items/cheese', 0, 274000, 270000, 20 * 60 * 1000);
            mooketSighting('/items/cheese', 0, 274000, 270000, 1 * 60 * 1000); // fresh, but off-limits

            await marketUndercutAlerts.refreshMooketObservations();
            check();

            expect(game.notified).toHaveLength(0);
            expect(marketUndercutAlerts.mooketObservations.size).toBe(0);
        });

        test('a sighting older than the window is no more evidence than a stale snapshot', async () => {
            game.settings[POOLED] = true;
            game.listings = [listing()];
            // No usable snapshot at all; the only figure is a 20m-old sighting
            mooketSighting('/items/cheese', 0, 274000, 270000, 20 * 60 * 1000);

            await marketUndercutAlerts.refreshMooketObservations();

            expect(game.notified).toHaveLength(0);
        });

        test('the fresher source wins and dates the message, even with both present', async () => {
            game.settings[POOLED] = true;
            game.listings = [listing()];
            // A snapshot that would itself fire, at 12m...
            setPrice('/items/cheese', 0, 276000, 270000, 12 * 60 * 1000);
            // ...and a fresher sighting at 2m with a different undercut price
            mooketSighting('/items/cheese', 0, 274000, 270000, 2 * 60 * 1000);

            await marketUndercutAlerts.refreshMooketObservations();

            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('ask now 274K');
            expect(game.notified[0].message).toContain('(as of ~2m ago)');
        });

        test('a sighting missing the defended side falls back to the snapshot', async () => {
            game.settings[POOLED] = true;
            game.listings = [listing({ isSell: false, price: 280000 })]; // buy order, defended by the bid
            // Snapshot bid outbids the order, 5m old
            setPrice('/items/cheese', 0, 320000, 300000, 5 * 60 * 1000);
            // A fresher sighting quotes only an ask — it must not erase the usable bid
            mooketSighting('/items/cheese', 0, 320000, -1, 1 * 60 * 1000);

            await marketUndercutAlerts.refreshMooketObservations();

            expect(game.notified).toHaveLength(1);
            expect(game.notified[0].message).toContain('bid now 300K');
            expect(game.notified[0].message).toContain('(as of ~5m ago)');
        });
    });

    // MarketAPI owns the always-on base snapshot timer. This optional feature
    // retains only its separately authorised pooled-history refresh, so enabling
    // undercut alerts cannot double the base cache checks or notifications.
    describe('refresh ownership', () => {
        const CACHE = marketAPI.CACHE_DURATION;

        test('never starts a second base-market fetch timer', async () => {
            await vi.advanceTimersByTimeAsync(4 * CACHE);
            expect(marketAPI.fetch).not.toHaveBeenCalled();
        });

        test('keeps refreshing the separately enabled pooled-history source', async () => {
            game.settings.market_pooledHistory = true;
            game.listings = [listing()];
            game.mooketRows['/items/cheese:0'] = [{ a: 274000, b: 270000, time: NOW / 1000 }];
            const fetchHistory = vi.spyOn(marketHistoryAPI, 'fetchHistory');

            await vi.advanceTimersByTimeAsync(CACHE);

            expect(fetchHistory).toHaveBeenCalledWith('/items/cheese', 0, 1, { volume: false });
            expect(marketAPI.fetch).not.toHaveBeenCalled();
            fetchHistory.mockRestore();
        });

        test('disable clears the pooled-history timer', async () => {
            game.settings.market_pooledHistory = true;
            game.listings = [listing()];
            const fetchHistory = vi.spyOn(marketHistoryAPI, 'fetchHistory');
            marketUndercutAlerts.disable();
            await vi.advanceTimersByTimeAsync(4 * CACHE);

            expect(fetchHistory).not.toHaveBeenCalled();
            fetchHistory.mockRestore();
        });
    });

    describe('while the tab is not connected', () => {
        test('an undercut is neither announced nor spent, and is announced once on reconnect', () => {
            game.listings = [listing()];
            setPrice('/items/cheese', 0, 274000, 270000);

            conn.connected = false;
            check();
            check();
            expect(game.notified).toHaveLength(0);

            goOnline();
            expect(game.notified).toHaveLength(1);

            check();
            expect(game.notified).toHaveLength(1);
        });

        test('a listing filled during the drop is not announced as undercut on reconnect', () => {
            game.listings = [listing()];
            setPrice('/items/cheese', 0, 274000, 270000);

            conn.connected = false;
            check();

            goOnline(() => {
                game.listings = [];
            });
            expect(game.notified).toHaveLength(0);
        });
    });
});

describe('settings schema backs the undercut alert', () => {
    test('the switch exists and is off until asked for', () => {
        const definition = getSettingDefinition(MASTER_SETTING);
        expect(definition).toBeTruthy();
        expect(definition.type).toBe('checkbox');
        expect(definition.default).toBe(false);
        expect(definition.help).toMatch(/15 minutes/i);
    });

    test('there is no separate refresh-interval setting — the cache cadence is fixed', () => {
        expect(getSettingDefinition('notifications_marketListingUndercut_refreshMinutes')).toBeFalsy();
    });
});

describe('settings schema backs the overbid table', () => {
    test('its help names the pooled-history opt-in, the source setting, and every host that source can use', () => {
        const panel = getSettingDefinition('market_overbidPanel');
        const pooled = getSettingDefinition('market_pooledHistory');
        const source = getSettingDefinition('market_historySource');
        expect(panel.help).toContain(pooled.label.replace('Market: ', ''));
        expect(panel.help).toContain(source.label);
        for (const option of source.options) {
            const host = /\(([^)]+)\)/.exec(option.label)[1];
            expect(panel.help).toContain(host);
        }
        expect(panel.help).not.toMatch(/makes no requests of its own/);
    });
});
