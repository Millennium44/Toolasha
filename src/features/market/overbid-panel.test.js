/** @vitest-environment happy-dom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';

const hoisted = vi.hoisted(() => ({
    listings: [],
    observations: {},
    handlers: {},
    marketHandlers: [],
    navigate: vi.fn(),
    setting: true,
    pooled: false,
    inFlight: false,
    tabs: null,
    tabLookups: 0,
    settingCallbacks: {},
    mooket: new Map(),
    refresh: vi.fn(async () => {}),
    characterId: 'c1',
    characterLoaded: true,
    store: {},
    storageSet: vi.fn(),
    storageGet: null,
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) =>
            hoisted.storageGet ? hoisted.storageGet(key) : (hoisted.store[key] ?? fallback),
        tryGet: async (key) => {
            const value = hoisted.storageGet ? await hoisted.storageGet(key) : hoisted.store[key];
            return value === undefined ? { found: false, value: null } : { found: true, value };
        },
        // A read-modify-write: `mutate` is handed what is stored (undefined when nothing is)
        update: async (key, mutate) => {
            const stored = key in hoisted.store ? structuredClone(hoisted.store[key]) : undefined;
            const next = mutate(stored, stored !== undefined);
            if (next !== undefined) hoisted.store[key] = next;
            return { written: next !== undefined, value: next };
        },
        // A write's fold runs against what is stored, as IndexedDB does inside the write's own transaction
        set: (...args) => {
            hoisted.storageSet(...args);
            const fold = args[4]?.fold;
            const stored = args[0] in hoisted.store ? structuredClone(hoisted.store[args[0]]) : undefined;
            hoisted.store[args[0]] = fold ? fold(stored, args[1]) : args[1];
            args[4]?.onLanded?.();
            return true;
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'market_pooledHistory' ? hoisted.pooled : hoisted.setting),
        onSettingChange: (key, fn) => {
            (hoisted.settingCallbacks[key] ||= []).push(fn);
            return () => {
                hoisted.settingCallbacks[key] = hoisted.settingCallbacks[key].filter((f) => f !== fn);
            };
        },
        Z_FLOATING_PANEL: 10000,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getMarketListings: () => hoisted.listings,
        get characterData() {
            return hoisted.characterLoaded ? {} : null;
        },
        getCurrentCharacterId: () => hoisted.characterId,
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }),
        on: (event, fn) => {
            (hoisted.handlers[event] ||= []).push(fn);
        },
        off: (event, fn) => {
            hoisted.handlers[event] = (hoisted.handlers[event] || []).filter((f) => f !== fn);
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        CACHE_DURATION: 15 * 60 * 1000,
        on: (fn) => hoisted.marketHandlers.push(fn),
        off: (fn) => {
            hoisted.marketHandlers = hoisted.marketHandlers.filter((f) => f !== fn);
        },
    },
}));
vi.mock('../notifications/market-undercut-alerts.js', () => ({
    default: {
        sideObservation: (hrid, level, isSell) =>
            hoisted.observations[`${hrid}:${level}:${isSell ? 'sell' : 'buy'}`] ?? null,
        mooketObservations: hoisted.mooket,
        distinctActiveItems: () => {
            const seen = new Map();
            for (const l of hoisted.listings) {
                if (l.status !== '/market_listing_status/active') continue;
                seen.set(`${l.itemHrid}:${l.enhancementLevel || 0}`, {
                    itemHrid: l.itemHrid,
                    enhancementLevel: l.enhancementLevel || 0,
                });
            }
            return [...seen.values()];
        },
        get mooketRefreshInFlight() {
            return hoisted.inFlight;
        },
        refreshMooketObservations: hoisted.refresh,
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: hoisted.navigate,
    visibleTabsContainer: () => {
        hoisted.tabLookups += 1;
        return hoisted.tabs;
    },
    insertTabInOrder: (container, tab) => container.appendChild(tab),
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: vi.fn(),
    saveGeometry: vi.fn(),
    saveOpenState: vi.fn(),
    reopenIfLeftOpen: vi.fn(),
    saveCollapsed: vi.fn(),
    wasCollapsed: vi.fn(async () => false),
    savedSize: vi.fn(async () => null),
    markPanelInteracted: vi.fn(),
    clampPanelToViewport: vi.fn(),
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

import overbidPanel, { classifyListings, currentBeatenListings, findBeatenListings } from './overbid-panel.js';

const ACTIVE = '/market_listing_status/active';
const CHEESE = '/items/cheese';
const NOW = 1_000_000_000;
const MAX = 15 * 60 * 1000;

function listing(over) {
    return { id: 1, status: ACTIVE, isSell: true, itemHrid: CHEESE, enhancementLevel: 0, price: 100, ...over };
}
function observe(map) {
    return (hrid, level, isSell) => map[`${hrid}:${level}:${isSell ? 'sell' : 'buy'}`] ?? null;
}
const fresh = (price) => ({ price, timestamp: NOW - 1000 });

describe('the live table reads your own listings through the band', () => {
    afterEach(() => {
        bands.byKey = {};
        hoisted.listings = [];
        hoisted.observations = {};
    });

    it('leaves out a listing whose clamped figure is itself or another of yours, and keeps a real rival', () => {
        const recent = { timestamp: Date.now() - 1000 };
        bands.byKey[`${CHEESE}:0`] = { min: 40, max: 80 };
        bands.byKey[`${CHEESE}:3`] = { min: 400, max: 800 };
        hoisted.listings = [
            // Two asks above the +0 band's top: the snapshot reads either back as 80
            listing({ id: 1, price: 100 }),
            listing({ id: 2, price: 90 }),
            // A +3 ask with a rival in front of it
            listing({ id: 3, enhancementLevel: 3, price: 700 }),
            // A +3 buy order below the band's bottom, read back at 400
            listing({ id: 4, enhancementLevel: 3, isSell: false, price: 300 }),
        ];
        hoisted.observations = {
            [`${CHEESE}:0:sell`]: { price: 80, clamped: true, ...recent },
            [`${CHEESE}:3:sell`]: { price: 650, clamped: true, ...recent },
            [`${CHEESE}:3:buy`]: { price: 400, clamped: true, ...recent },
        };
        expect(currentBeatenListings().map((row) => row.id)).toEqual([3]);
    });

    it('a raw pooled sighting at the band edge is a rival, not your own listing read back', () => {
        bands.byKey[`${CHEESE}:0`] = { min: 40, max: 80 };
        hoisted.listings = [listing({ id: 1, price: 100 })];
        hoisted.observations = { [`${CHEESE}:0:sell`]: { price: 80, clamped: false, timestamp: Date.now() - 1000 } };
        expect(currentBeatenListings().map((row) => row.id)).toEqual([1]);
    });
});

describe('findBeatenListings', () => {
    it('flags a sell listing with a cheaper ask', () => {
        const rows = findBeatenListings([listing()], observe({ [`${CHEESE}:0:sell`]: fresh(90) }), NOW, MAX);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ itemHrid: CHEESE, isSell: true, price: 100, bestPrice: 90 });
    });

    it('flags a buy order with a higher bid, not a lower one', () => {
        const buy = listing({ isSell: false, price: 100 });
        expect(findBeatenListings([buy], observe({ [`${CHEESE}:0:buy`]: fresh(110) }), NOW, MAX)).toHaveLength(1);
        expect(findBeatenListings([buy], observe({ [`${CHEESE}:0:buy`]: fresh(90) }), NOW, MAX)).toHaveLength(0);
    });

    it('does not count a matching price, stale data or no data', () => {
        expect(findBeatenListings([listing()], observe({ [`${CHEESE}:0:sell`]: fresh(100) }), NOW, MAX)).toEqual([]);
        const stale = { price: 50, timestamp: NOW - MAX - 1 };
        expect(findBeatenListings([listing()], observe({ [`${CHEESE}:0:sell`]: stale }), NOW, MAX)).toEqual([]);
        expect(findBeatenListings([listing()], observe({}), NOW, MAX)).toEqual([]);
    });

    it('ignores listings that are not active', () => {
        const done = listing({ status: '/market_listing_status/filled' });
        expect(findBeatenListings([done], observe({ [`${CHEESE}:0:sell`]: fresh(1) }), NOW, MAX)).toEqual([]);
    });

    it('does not count a price in front of you that is your own other listing', () => {
        const mine = [listing({ id: 1, price: 100 }), listing({ id: 2, price: 90 })];
        // Best ask 90 is listing 2 itself; listing 1 is behind your own order
        const rows = findBeatenListings(mine, observe({ [`${CHEESE}:0:sell`]: fresh(90) }), NOW, MAX);
        expect(rows).toEqual([]);
        // An own listing at the same price as this one does not hide a real rival
        const same = [listing({ id: 1, price: 100 }), listing({ id: 2, price: 100 })];
        expect(findBeatenListings(same, observe({ [`${CHEESE}:0:sell`]: fresh(90) }), NOW, MAX)).toHaveLength(2);
    });

    it('keeps enhancement levels apart', () => {
        const rows = findBeatenListings(
            [listing({ id: 1, enhancementLevel: 0 }), listing({ id: 2, enhancementLevel: 5 })],
            observe({ [`${CHEESE}:5:sell`]: fresh(10) }),
            NOW,
            MAX
        );
        expect(rows.map((r) => r.id)).toEqual([2]);
        expect(rows[0].enhancementLevel).toBe(5);
        // An own listing at another level never shadows this one
        const mine = [
            listing({ id: 1, enhancementLevel: 0, price: 100 }),
            listing({ id: 2, enhancementLevel: 5, price: 5 }),
        ];
        const kept = findBeatenListings(mine, observe({ [`${CHEESE}:0:sell`]: fresh(90) }), NOW, MAX);
        expect(kept.map((r) => r.id)).toEqual([1]);
    });
});

describe('classifyListings: probably beaten', () => {
    const old = (price, minutes = 58) => ({ price, timestamp: NOW - minutes * 60_000 });
    const classify = (listings, map) => classifyListings(listings, observe(map), NOW, MAX);

    it('a beaten listing with a figure past the bar is probable, with its age, not beaten', () => {
        const result = classify([listing()], { [`${CHEESE}:0:sell`]: old(90) });
        expect(result.beaten).toEqual([]);
        expect(result.probable).toHaveLength(1);
        expect(result.probable[0]).toMatchObject({ id: 1, bestPrice: 90, price: 100, probable: true });
        expect(result.probable[0].ageMs).toBe(58 * 60_000);
        expect(result.unknown).toBe(0);
        expect(result.settled.size).toBe(0);
    });

    it('a stale figure that does not beat the listing is unknown, never settled', () => {
        const result = classify([listing()], { [`${CHEESE}:0:sell`]: old(100) });
        expect(result.probable).toEqual([]);
        expect(result.settled.size).toBe(0);
        expect(result.unknownRows).toMatchObject([{ id: 1, itemHrid: CHEESE, enhancementLevel: 0, isSell: true }]);
    });

    it('a figure that is your own other listing is unknown when stale and settled when fresh', () => {
        const mine = [listing({ id: 1, price: 100 }), listing({ id: 2, price: 90 })];
        const stale = classify(mine, { [`${CHEESE}:0:sell`]: old(90) });
        expect(stale.probable).toEqual([]);
        expect(stale.unknown).toBe(2);
        const freshResult = classify(mine, { [`${CHEESE}:0:sell`]: fresh(90) });
        expect(freshResult.settled.has(1)).toBe(true);
    });

    it('the band clamp applies to a stale clamped figure, not to a raw one', () => {
        const clamp = (price) => Math.min(price, 80);
        const mine = [listing({ id: 1, price: 100 })];
        const clamped = classifyListings(
            mine,
            observe({ [`${CHEESE}:0:sell`]: { ...old(80), clamped: true } }),
            NOW,
            MAX,
            clamp
        );
        expect(clamped.probable).toEqual([]);
        expect(clamped.unknown).toBe(1);
        const raw = classifyListings(mine, observe({ [`${CHEESE}:0:sell`]: old(80) }), NOW, MAX, clamp);
        expect(raw.probable).toHaveLength(1);
    });

    it('a figure taken before the listing was created says nothing about it', () => {
        const created = new Date(NOW - 30 * 60_000).toISOString();
        const result = classify([listing({ createdTimestamp: created })], { [`${CHEESE}:0:sell`]: old(90) });
        expect(result.probable).toEqual([]);
        expect(result.unknown).toBe(1);
        // Taken after it was created: probable
        const earlier = new Date(NOW - 90 * 60_000).toISOString();
        const kept = classify([listing({ createdTimestamp: earlier })], { [`${CHEESE}:0:sell`]: old(90) });
        expect(kept.probable).toHaveLength(1);
        // The game's nine-digit fractions parse
        expect(Number.isFinite(Date.parse('2026-11-01T22:46:14.129627384Z'))).toBe(true);
    });

    it('keeps two listings, a stack of three, levels and a buy and a sell of one item apart', () => {
        const mine = [
            listing({ id: 1, price: 100 }),
            listing({ id: 2, price: 100 }),
            listing({ id: 3, price: 100 }),
            listing({ id: 4, enhancementLevel: 3, price: 100 }),
            listing({ id: 5, isSell: false, price: 10 }),
        ];
        const result = classify(mine, {
            [`${CHEESE}:0:sell`]: old(90),
            [`${CHEESE}:3:sell`]: fresh(90),
            [`${CHEESE}:0:buy`]: old(20, 120),
        });
        expect(result.probable.map((r) => r.id)).toEqual([1, 2, 3, 5]);
        expect(result.probable.find((r) => r.id === 5)).toMatchObject({ isSell: false, bestPrice: 20 });
        expect(result.beaten.map((r) => r.id)).toEqual([4]);
    });

    it('no listings, only unknown and no figure at all', () => {
        expect(classify([], {})).toMatchObject({ beaten: [], probable: [], unknown: 0, unknownRows: [] });
        const result = classify([listing({ id: 1 }), listing({ id: 2, enhancementLevel: 2 })], {});
        expect(result.unknownRows.map((r) => r.enhancementLevel)).toEqual([0, 2]);
    });
});

describe('panel', () => {
    const fire = () => hoisted.handlers.market_listings_updated.forEach((fn) => fn());
    const root = () => document.getElementById('toolasha-overbidPanel-panel');

    beforeEach(async () => {
        resetSpriteSheetCache();
        hoisted.listings = [];
        hoisted.observations = {};
        hoisted.handlers = {};
        hoisted.marketHandlers = [];
        hoisted.navigate.mockClear();
        hoisted.pooled = false;
        hoisted.inFlight = false;
        hoisted.tabs = null;
        hoisted.mooket.clear();
        hoisted.refresh.mockClear();
        hoisted.characterId = 'c1';
        hoisted.characterLoaded = true;
        hoisted.store = {};
        hoisted.storageSet.mockClear();
        hoisted.storageGet = null;
        document.body.innerHTML = '';
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        overbidPanel.prunedOwner = null;
        // Handlers are reset above, so the once-only login watch has to be attached again
        overbidPanel.loginWatch = false;
        await overbidPanel.initialize();
    });
    afterEach(() => {
        overbidPanel.disable();
        vi.useRealTimers();
        resetSpriteSheetCache();
    });

    it('stays away while nothing is beaten, opens when something is, closes when resolved', () => {
        expect(root()).toBeNull();
        hoisted.listings = [listing()];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).not.toBeNull();
        expect(root().textContent).toContain('Overbid table');
        expect(root().textContent).not.toContain('Your items have been overbid');
        expect(root().querySelectorAll('tbody tr')).toHaveLength(1);
        expect(root().textContent).toContain('Sell');
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(100);
        fire();
        expect(root()).toBeNull();
    });

    it('lists only beaten rows with the enhancement level on the name', () => {
        hoisted.listings = [listing({ id: 1 }), listing({ id: 2, enhancementLevel: 3, isSell: false, price: 50 })];
        hoisted.observations[`${CHEESE}:3:buy`] = fresh(60);
        fire();
        const rows = root().querySelectorAll('tbody tr');
        expect(rows).toHaveLength(1);
        expect(rows[0].textContent).toContain('cheese +3');
        expect(rows[0].textContent).toContain('Buy');
    });

    it('clicking a name navigates with the hrid and level', () => {
        hoisted.listings = [listing({ enhancementLevel: 4 })];
        hoisted.observations[`${CHEESE}:4:sell`] = fresh(1);
        fire();
        root().querySelector('a').click();
        expect(hoisted.navigate).toHaveBeenCalledWith(CHEESE, 4);
    });

    it('native item artwork keeps duplicate tiers separate and follows the original link', () => {
        document.body.insertAdjacentHTML(
            'afterbegin',
            '<svg><use xlink:href="/static/media/items_sprite.current.svg#coin"></use></svg>'
        );
        hoisted.listings = [listing(), listing({ id: 2, enhancementLevel: 7 })];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        hoisted.observations[`${CHEESE}:7:sell`] = fresh(80);
        fire();
        const links = [...root().querySelectorAll('tbody a')];
        expect(links.map((link) => link.textContent)).toEqual(['cheese', 'cheese +7']);
        for (const link of links) {
            expect(link.querySelector('use').getAttribute('href')).toBe(
                '/static/media/items_sprite.current.svg#cheese'
            );
            expect(link.querySelector('svg').getAttribute('aria-hidden')).toBe('true');
        }
        links[1].querySelector('use').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(hoisted.navigate).toHaveBeenCalledExactlyOnceWith(CHEESE, 7);
        fire();
        expect(root().querySelectorAll('.toolasha-item-label svg')).toHaveLength(2);
    });

    it('keeps names before the sprite is available and fills them on a later update', () => {
        hoisted.listings = [listing({ enhancementLevel: 7 })];
        hoisted.observations[`${CHEESE}:7:sell`] = fresh(90);
        fire();
        expect(root().querySelector('a').textContent).toBe('cheese +7');
        expect(root().querySelector('.toolasha-item-label svg')).toBeNull();
        document.body.insertAdjacentHTML(
            'afterbegin',
            '<svg><use href="/static/media/items_sprite.current.svg#coin"></use></svg>'
        );
        fire();
        expect(root().querySelectorAll('.toolasha-item-label svg')).toHaveLength(1);
        expect(root().querySelector('a').textContent).toBe('cheese +7');
    });

    it('minimize folds the body and survives later updates', () => {
        hoisted.listings = [listing()];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        root().querySelector('.toolasha-minimize-btn').click();
        expect(root().dataset.minimized).toBe('true');
        fire();
        expect(root().dataset.minimized).toBe('true');
    });

    it('a dismissed panel stays away until a different listing is beaten', () => {
        hoisted.listings = [listing({ id: 1 })];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
        expect(root()).toBeNull();
        fire();
        expect(root()).toBeNull();
        hoisted.listings = [listing({ id: 1 }), listing({ id: 2, enhancementLevel: 1 })];
        hoisted.observations[`${CHEESE}:1:sell`] = fresh(1);
        fire();
        expect(root()).not.toBeNull();
    });

    it('a listing of the item whose order book is on screen never pops the panel, even after leaving', () => {
        const viewing = (level) =>
            `<div class="MarketplacePanel_currentItem__x"><svg><use href="/static/media/items_sprite.svg#cheese"></use></svg>${
                level ? `<div class="Item_enhancementLevel__y">+${level}</div>` : ''
            }</div>`;
        document.body.insertAdjacentHTML('beforeend', viewing(0));
        hoisted.listings = [listing({ id: 1 }), listing({ id: 2, enhancementLevel: 2 })];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).toBeNull();
        // Leaving the order book does not bring it up for what was already seen
        document.querySelector('[class*="MarketplacePanel_currentItem"]').remove();
        fire();
        expect(root()).toBeNull();
        // The same item at another level is a different listing, and it still pops
        document.body.insertAdjacentHTML('beforeend', viewing(0));
        hoisted.observations[`${CHEESE}:2:sell`] = fresh(1);
        fire();
        expect(root()).not.toBeNull();
        expect(root().querySelectorAll('tbody tr')).toHaveLength(2);
    });

    it('drops a row once its figure ages past the freshness window, with no event', () => {
        hoisted.listings = [listing()];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).not.toBeNull();
        vi.advanceTimersByTime(MAX + 10_000);
        expect(root()).toBeNull();
    });

    it('reads the initialized alerts through the bundle namespace when it exists', () => {
        hoisted.listings = [listing()];
        // The bundled copy knows nothing; the namespace copy holds the sighting
        window.Toolasha = {
            UI: { marketUndercutAlerts: { sideObservation: () => ({ price: 50, timestamp: Date.now() - 1000 }) } },
        };
        try {
            fire();
            expect(root()).not.toBeNull();
            expect(root().textContent).toContain('cheese');
        } finally {
            delete window.Toolasha;
        }
    });

    it('a dismissal survives a freshness gap but not fresh evidence of being competitive', () => {
        hoisted.listings = [listing({ id: 1 })];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
        expect(root()).toBeNull();
        // The figure goes unknown, then the same beaten price comes back
        delete hoisted.observations[`${CHEESE}:0:sell`];
        fire();
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).toBeNull();
        // Fresh evidence that it is competitive again makes the next beating news
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(100);
        fire();
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).not.toBeNull();
    });

    it('asks the shared refresh for pooled sightings of a newly listed item, once and debounced', async () => {
        hoisted.pooled = true;
        hoisted.listings = [listing({ id: 1 })];
        fire();
        fire();
        expect(hoisted.refresh).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(1);
        // The same unknown item is not asked for again on later messages
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(1);
        // A new item is
        hoisted.listings = [listing({ id: 1 }), listing({ id: 2, enhancementLevel: 2 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(2);
    });

    it('asks for no sightings unless pooled history is on, or when disabled before the debounce ends', async () => {
        hoisted.listings = [listing({ id: 1 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).not.toHaveBeenCalled();
        hoisted.pooled = true;
        hoisted.listings = [listing({ id: 5, enhancementLevel: 9 })];
        fire();
        overbidPanel.disable();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).not.toHaveBeenCalled();
    });

    it('fetches missing sightings when pooled history is turned on mid-session, with no listing event', async () => {
        hoisted.listings = [listing({ id: 1 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).not.toHaveBeenCalled();
        hoisted.pooled = true;
        hoisted.settingCallbacks.market_pooledHistory.forEach((fn) => fn(true));
        hoisted.settingCallbacks.market_pooledHistory.forEach((fn) => fn(true));
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(1);
    });

    it('turning pooled history off and on again asks afresh for an item already requested', async () => {
        hoisted.pooled = true;
        hoisted.listings = [listing({ id: 1 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(1);
        hoisted.pooled = false;
        hoisted.settingCallbacks.market_pooledHistory.forEach((fn) => fn(false));
        hoisted.pooled = true;
        hoisted.settingCallbacks.market_pooledHistory.forEach((fn) => fn(true));
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(2);
    });

    it('retries a newly listed item after a refresh that was already in flight', async () => {
        hoisted.pooled = true;
        hoisted.inFlight = true;
        hoisted.listings = [listing({ id: 1 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        // The running refresh cannot see the item, so nothing was started and the item is not written off
        expect(hoisted.refresh).not.toHaveBeenCalled();
        hoisted.inFlight = false;
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(1);
    });

    it('an auto-hide for want of fresh evidence is not a dismissal: the same beaten listing reopens it', () => {
        hoisted.listings = [listing({ id: 1 })];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).not.toBeNull();
        // The evidence expires and the panel hides itself
        delete hoisted.observations[`${CHEESE}:0:sell`];
        fire();
        expect(root()).toBeNull();
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        expect(root()).not.toBeNull();
    });

    it('a relisted item with a stale sighting, or an earlier request mark, is asked for again', async () => {
        hoisted.pooled = true;
        hoisted.listings = [listing({ id: 1 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(1);
        // The listing leaves, then the item is listed again
        hoisted.listings = [];
        fire();
        hoisted.listings = [listing({ id: 2 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(2);
        // A sighting older than the freshness window counts as missing
        hoisted.listings = [];
        fire();
        hoisted.mooket.set(`${CHEESE}:0`, { timestamp: NOW - MAX - 1000 });
        hoisted.listings = [listing({ id: 3 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(3);
        // A fresh one does not
        hoisted.listings = [];
        fire();
        hoisted.mooket.set(`${CHEESE}:0`, { timestamp: Date.now() - 1000 });
        hoisted.listings = [listing({ id: 4 })];
        fire();
        await vi.advanceTimersByTimeAsync(2500);
        expect(hoisted.refresh).toHaveBeenCalledTimes(3);
    });

    describe('hiding items', () => {
        const STORE_KEY = 'overbidPanel_hidden_c1';
        const SWORD = '/items/sword';
        const closeX = () => root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
        const hideBtn = (n = 0) => root().querySelectorAll('[data-overbid-hide]')[n];
        const toggleLine = () => root().querySelector('[data-overbid-toggle-hidden]');
        const tableRows = () => root().querySelectorAll('tbody tr');

        function beat() {
            hoisted.listings = [
                listing({ id: 1, itemHrid: SWORD, enhancementLevel: 3, price: 100 }),
                listing({ id: 2, itemHrid: SWORD, enhancementLevel: 3, price: 120 }),
                listing({ id: 3, itemHrid: SWORD, enhancementLevel: 5, price: 100 }),
                listing({ id: 4, itemHrid: SWORD, enhancementLevel: 3, isSell: false, price: 10 }),
                listing({ id: 5, itemHrid: CHEESE, price: 100 }),
            ];
            hoisted.observations[`${SWORD}:3:sell`] = fresh(90);
            hoisted.observations[`${SWORD}:5:sell`] = fresh(90);
            hoisted.observations[`${SWORD}:3:buy`] = fresh(20);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
        }

        async function withTab() {
            const container = document.createElement('div');
            const native = document.createElement('button');
            native.setAttribute('role', 'tab');
            container.appendChild(native);
            document.body.appendChild(container);
            hoisted.tabs = container;
            overbidPanel.disable();
            await overbidPanel.initialize();
            return container.querySelector.bind(container, '[data-mwi-overbid-tab="true"]');
        }

        it('hides every listing of that item, level and side, and nothing else, and persists the key', () => {
            beat();
            expect(tableRows()).toHaveLength(5);
            const control = hideBtn(0);
            expect(control.title).toBe('Hide this item from the table');
            control.click();
            // Both sell +3 sword listings go; sell +5, buy +3 and the cheese stay
            expect([...tableRows()].map((r) => r.dataset.listingId)).toEqual(['3', '4', '5']);
            expect(root().textContent).toContain('Overbid table (3, 2 hidden)');
            expect(hoisted.storageSet).toHaveBeenLastCalledWith(
                STORE_KEY,
                [`${SWORD}:3:sell`],
                'settings',
                true,
                expect.anything()
            );
            expect(toggleLine().textContent).toBe('Show hidden (2)');
        });

        it('Show hidden reveals dimmed rows with an unhide control, and unhide restores them', () => {
            beat();
            hideBtn(0).click();
            toggleLine().click();
            expect(toggleLine().textContent).toBe('Hide hidden');
            expect(tableRows()).toHaveLength(5);
            const dimmed = root().querySelectorAll('tr[data-overbid-hidden="true"]');
            expect(dimmed).toHaveLength(2);
            expect(dimmed[0].querySelector('[data-overbid-hide]')).toBeNull();
            dimmed[0].querySelector('[data-overbid-unhide]').click();
            expect(tableRows()).toHaveLength(5);
            expect(root().querySelectorAll('tr[data-overbid-hidden="true"]')).toHaveLength(0);
            expect(toggleLine()).toBeNull();
            expect(hoisted.storageSet).toHaveBeenLastCalledWith(STORE_KEY, [], 'settings', true, expect.anything());
            expect(root().querySelectorAll('[data-overbid-hide]')).toHaveLength(5);
        });

        it('hiding and toggling never close the panel or count as a dismissal', () => {
            beat();
            hideBtn(0).click();
            toggleLine().click();
            toggleLine().click();
            expect(root()).not.toBeNull();
            expect(overbidPanel.dismissed.size).toBe(0);
        });

        it('a hidden row is not part of a dismissal and does not pop the panel open', () => {
            beat();
            hideBtn(0).click();
            closeX();
            expect(root()).toBeNull();
            fire();
            expect([...overbidPanel.dismissed].sort()).toEqual([3, 4, 5]);
            // The hidden item is relisted under a new id at a new price: still hidden, still silent
            hoisted.listings = hoisted.listings.map((l) => (l.id === 1 ? { ...l, id: 9, price: 95 } : l));
            fire();
            expect(root()).toBeNull();
            // A hidden-only beaten set never opens it
            hoisted.listings = [listing({ id: 20, itemHrid: SWORD, enhancementLevel: 3, price: 100 })];
            fire();
            expect(root()).toBeNull();
        });

        it('a tab close does not dismiss hidden rows either', async () => {
            const tab = await withTab();
            beat();
            hideBtn(0).click();
            tab().click();
            expect(root()).toBeNull();
            expect(overbidPanel.dismissed.has(1)).toBe(false);
            expect(overbidPanel.dismissed.has(2)).toBe(false);
            expect(overbidPanel.dismissed.has(5)).toBe(true);
        });

        it('with every beaten row hidden an open panel stays open and offers them back', () => {
            hoisted.listings = [listing({ id: 1 }), listing({ id: 2, price: 120 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            hideBtn(0).click();
            expect(root()).not.toBeNull();
            expect(root().textContent).toContain('All overbid items are hidden.');
            expect(root().textContent).not.toContain('Nothing is undercut');
            expect(root().textContent).toContain('Overbid table (0, 2 hidden)');
            fire();
            expect(root()).not.toBeNull();
            toggleLine().click();
            expect(tableRows()).toHaveLength(2);
            expect(root().textContent).not.toContain('All overbid items are hidden.');
            // Closing it and updating again keeps it closed
            closeX();
            expect(root()).toBeNull();
            fire();
            expect(root()).toBeNull();
        });

        it('show-hidden resets once no hidden row is beaten any more', () => {
            beat();
            hideBtn(0).click();
            toggleLine().click();
            expect(overbidPanel.showHidden).toBe(true);
            hoisted.observations[`${SWORD}:3:sell`] = fresh(200);
            fire();
            expect(toggleLine()).toBeNull();
            expect(overbidPanel.showHidden).toBe(false);
        });

        it('a manual open with everything hidden shows the toggle, not the nothing-beaten line', async () => {
            const tab = await withTab();
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`];
            await overbidPanel.loadHidden();
            hoisted.listings = [listing({ id: 1 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(root()).toBeNull();
            tab().click();
            expect(root().textContent).toContain('All overbid items are hidden.');
            expect(toggleLine().textContent).toBe('Show hidden (1)');
        });

        it('restores the saved keys on initialize, so a hidden item does not open the panel', async () => {
            overbidPanel.disable();
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`];
            hoisted.listings = [listing({ id: 1 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            await overbidPanel.initialize();
            expect(root()).toBeNull();
            expect(overbidPanel.hidden.has(`${CHEESE}:0:sell`)).toBe(true);
        });

        it('prunes a key at login when no active listing of that item, level and side remains', async () => {
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`, `${CHEESE}:0:buy`, `${SWORD}:3:sell`];
            await overbidPanel.loadHidden();
            // Cheese sell is live; cheese buy is only a filled listing; the sword is at another level
            hoisted.listings = [
                listing({ id: 1 }),
                listing({ id: 2, isSell: false, status: '/market_listing_status/filled' }),
                listing({ id: 3, itemHrid: SWORD, enhancementLevel: 4 }),
            ];
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            await vi.advanceTimersByTimeAsync(0);
            expect([...overbidPanel.hidden]).toEqual([`${CHEESE}:0:sell`]);
            expect(hoisted.storageSet).toHaveBeenLastCalledWith(
                STORE_KEY,
                [`${CHEESE}:0:sell`],
                'settings',
                true,
                expect.anything()
            );
        });

        it('does not prune while listings are not loaded, nor on a plain listings update', async () => {
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`];
            await overbidPanel.loadHidden();
            // Before the character's data arrives the list reads as empty too
            hoisted.characterLoaded = false;
            hoisted.listings = [];
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            await vi.advanceTimersByTimeAsync(0);
            hoisted.characterLoaded = true;
            hoisted.listings = undefined;
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            await vi.advanceTimersByTimeAsync(0);
            expect(overbidPanel.hidden.has(`${CHEESE}:0:sell`)).toBe(true);
            // A cancel-then-relist gap: another item is listed, the hidden one briefly is not
            hoisted.listings = [listing({ id: 7, itemHrid: SWORD })];
            fire();
            expect(overbidPanel.hidden.has(`${CHEESE}:0:sell`)).toBe(true);
            expect(hoisted.storageSet).not.toHaveBeenCalled();
        });

        it('a listing canceled while the login read is in flight does not forget its hide', async () => {
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`, `${SWORD}:3:sell`];
            hoisted.listings = [listing({ id: 1 }), listing({ id: 2, itemHrid: SWORD, enhancementLevel: 3 })];
            let release;
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            hoisted.storageGet = async (key) => {
                await gate;
                return hoisted.store[key] ?? [];
            };
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            // Both listings were live when the read began; the cheese one is canceled before it returns
            hoisted.listings = [listing({ id: 2, itemHrid: SWORD, enhancementLevel: 3 })];
            release();
            await vi.advanceTimersByTimeAsync(0);
            expect([...overbidPanel.hidden].sort()).toEqual([`${CHEESE}:0:sell`, `${SWORD}:3:sell`].sort());
            expect(hoisted.storageSet).not.toHaveBeenCalled();
        });

        it('a listing relisted while the login read is in flight keeps its restored hide', async () => {
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`, `${SWORD}:3:sell`];
            // The cheese listing is absent when the read begins
            hoisted.listings = [listing({ id: 2, itemHrid: SWORD, enhancementLevel: 3 })];
            let release;
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            hoisted.storageGet = async (key) => {
                await gate;
                return hoisted.store[key] ?? [];
            };
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            hoisted.listings = [listing({ id: 5 }), listing({ id: 2, itemHrid: SWORD, enhancementLevel: 3 })];
            release();
            await vi.advanceTimersByTimeAsync(0);
            expect([...overbidPanel.hidden].sort()).toEqual([`${CHEESE}:0:sell`, `${SWORD}:3:sell`].sort());
            expect(hoisted.storageSet).not.toHaveBeenCalled();
        });

        it('a hide made while the login read is in flight survives the prune', async () => {
            hoisted.store[STORE_KEY] = [`${SWORD}:3:sell`];
            // No cheese listing is live: only the in-flight rule keeps the fresh cheese hide
            hoisted.listings = [listing({ id: 9, itemHrid: '/items/milk' })];
            let release;
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            hoisted.storageGet = async (key) => {
                await gate;
                return hoisted.store[key] ?? [];
            };
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            // The player hides the cheese row mid-read; it is not in storage yet
            overbidPanel.setHidden({ itemHrid: CHEESE, enhancementLevel: 0, isSell: true }, true);
            release();
            await vi.advanceTimersByTimeAsync(0);
            // The sword key (stored, no live listing) is forgotten; the fresh cheese hide is kept
            expect([...overbidPanel.hidden]).toEqual([`${CHEESE}:0:sell`]);
        });

        it('a loaded character with no listings at all prunes every key', async () => {
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`, `${SWORD}:3:sell`];
            await overbidPanel.loadHidden();
            hoisted.listings = [];
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            await vi.advanceTimersByTimeAsync(0);
            expect(overbidPanel.hidden.size).toBe(0);
            expect(hoisted.storageSet).toHaveBeenLastCalledWith(STORE_KEY, [], 'settings', true, expect.anything());
        });

        it('turning the setting off and on mid-session keeps a hide whose listing is briefly canceled', async () => {
            overbidPanel.disable();
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`];
            hoisted.listings = [listing({ id: 1 }), listing({ id: 2, itemHrid: SWORD })];
            await overbidPanel.initialize();
            expect(overbidPanel.hidden.has(`${CHEESE}:0:sell`)).toBe(true);
            // The cheese listing is canceled to be relisted; an unrelated sword listing keeps the snapshot nonempty
            hoisted.listings = [listing({ id: 2, itemHrid: SWORD })];
            overbidPanel.disable();
            await overbidPanel.initialize();
            expect(overbidPanel.hidden.has(`${CHEESE}:0:sell`)).toBe(true);
            expect(hoisted.storageSet).not.toHaveBeenCalled();
        });

        it('a login while the panel is turned off makes the next start prune again', async () => {
            overbidPanel.disable();
            hoisted.store[STORE_KEY] = [`${CHEESE}:0:sell`];
            hoisted.listings = [listing({ id: 1 }), listing({ id: 2, itemHrid: SWORD })];
            await overbidPanel.initialize();
            overbidPanel.disable();
            // Away and back to the same character while off; the cheese listing is gone by then
            hoisted.listings = [listing({ id: 2, itemHrid: SWORD })];
            hoisted.handlers.character_initialized.forEach((fn) => fn());
            await overbidPanel.initialize();
            expect(overbidPanel.hidden.has(`${CHEESE}:0:sell`)).toBe(false);
        });

        it('the first start after switching to another character still prunes against its listings', async () => {
            overbidPanel.disable();
            hoisted.characterId = 'c2';
            hoisted.store.overbidPanel_hidden_c2 = [`${CHEESE}:0:sell`];
            hoisted.listings = [listing({ id: 2, itemHrid: SWORD })];
            await overbidPanel.initialize();
            expect(overbidPanel.hidden.size).toBe(0);
        });

        it('a load that resolves after a character switch does not apply to the new character', async () => {
            overbidPanel.disable();
            let release;
            hoisted.storageGet = () => new Promise((resolve) => (release = resolve));
            const starting = overbidPanel.initialize();
            await Promise.resolve();
            overbidPanel.disable();
            hoisted.characterId = 'c2';
            release([`${CHEESE}:0:sell`]);
            await starting;
            expect(overbidPanel.hidden.size).toBe(0);
            expect(overbidPanel.hiddenOwner).toBeNull();
        });

        it('keeps each character apart and forgets the set on disable', async () => {
            beat();
            hideBtn(0).click();
            overbidPanel.disable();
            expect(overbidPanel.hidden.size).toBe(0);
            hoisted.characterId = 'c2';
            await overbidPanel.initialize();
            expect(overbidPanel.hidden.size).toBe(0);
        });

        it('caps the remembered set', () => {
            for (let i = 0; i < 205; i++) {
                overbidPanel.setHidden({ itemHrid: `/items/i${i}`, enhancementLevel: 0, isSell: true }, true);
            }
            expect(overbidPanel.hidden.size).toBe(200);
            expect(overbidPanel.hidden.has('/items/i0:0:sell')).toBe(false);
            expect(overbidPanel.hidden.has('/items/i204:0:sell')).toBe(true);
        });
    });

    describe('hidden and silenced rows that cannot be read', () => {
        async function startUnreadable() {
            overbidPanel.disable();
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            hoisted.storageGet = () => {
                throw new Error('read failed');
            };
            await overbidPanel.initialize();
        }

        it('pops up for nothing, says so when opened, and answers that the silences are not loaded', async () => {
            await startUnreadable();
            expect(root()?.style.display ?? 'none').toBe('none');
            expect(overbidPanel.silencesLoaded()).toBe(false);

            overbidPanel.openNow();
            expect(root().querySelector('[data-overbid-unread]')).not.toBeNull();
            expect(root().querySelectorAll('tbody tr')).toHaveLength(1);
        });

        it('is read again, and then alerts on what is not silenced', async () => {
            await startUnreadable();
            hoisted.storageGet = null;

            await vi.advanceTimersByTimeAsync(5000);

            expect(overbidPanel.silencesLoaded()).toBe(true);
            expect(root().style.display).not.toBe('none');
            expect(root().querySelector('[data-overbid-unread]')).toBeNull();
        });
    });

    describe('silencing one listing', () => {
        const SWORD = '/items/sword';
        const KEY = 'overbidPanel_silenced_c1';
        const tableRows = () => (root() ? [...root().querySelectorAll('tbody tr')] : []);
        const toggleLine = () => root().querySelector('[data-overbid-toggle-hidden]');
        const flush = async () => {
            for (let i = 0; i < 5; i++) await Promise.resolve();
        };

        function setup() {
            hoisted.listings = [
                listing({ id: 11, price: 100 }), // sell, beaten by 90
                listing({ id: 12, isSell: false, price: 100 }), // buy, beaten by 110
                listing({ id: 13, price: 120 }), // a second sell cheese, beaten by 90 as well
            ];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            hoisted.observations[`${CHEESE}:0:buy`] = fresh(110);
            fire();
        }

        it('silences a sell and a buy listing: counted out, shown only under Show hidden', () => {
            setup();
            expect(tableRows()).toHaveLength(3);
            expect(overbidPanel.silenceListing(11)).toBe(true);
            expect(overbidPanel.silenceListing(12)).toBe(true);
            expect(overbidPanel.isListingSilenced(11)).toBe(true);
            expect(tableRows().map((r) => r.dataset.listingId)).toEqual(['13']);
            expect(root().textContent).toContain('Overbid table (1, 2 hidden)');
            expect(toggleLine().textContent).toBe('Show hidden (2)');
            toggleLine().click();
            const dimmed = root().querySelectorAll('tr[data-overbid-hidden="true"]');
            expect(dimmed).toHaveLength(2);
            expect(dimmed[0].querySelector('[data-overbid-unhide]').title).toBe('Stop silencing this listing');
        });

        it('the undo control ends the silence', () => {
            setup();
            overbidPanel.silenceListing(11);
            toggleLine().click();
            root().querySelector('tr[data-overbid-hidden="true"] [data-overbid-unhide]').click();
            expect(overbidPanel.isListingSilenced(11)).toBe(false);
            expect(tableRows()).toHaveLength(3);
        });

        it('a second listing of the same item stays alerted and counted', () => {
            setup();
            overbidPanel.silenceListing(11);
            expect(tableRows().map((r) => r.dataset.listingId)).toContain('13');
            expect(overbidPanel.isListingSilenced(13)).toBe(false);
        });

        it('a strictly better price brings a sell back and announces it once; an equal price does not', () => {
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            overbidPanel.silenceListing(11);
            expect(tableRows()).toHaveLength(0);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(tableRows()).toHaveLength(0);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(95); // worse for the rival: still quiet
            fire();
            expect(tableRows()).toHaveLength(0);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(89);
            fire();
            expect(overbidPanel.isListingSilenced(11)).toBe(false);
            expect(tableRows()).toHaveLength(1);
            // Announced once: the player closes it, and the same figure does not open it again
            root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
            fire();
            expect(root()).toBeNull();
        });

        it('a higher bid beats a silenced buy; an equal one does not', () => {
            hoisted.listings = [listing({ id: 12, isSell: false, price: 100 })];
            hoisted.observations[`${CHEESE}:0:buy`] = fresh(110);
            fire();
            overbidPanel.silenceListing(12);
            hoisted.observations[`${CHEESE}:0:buy`] = fresh(110);
            fire();
            expect(tableRows()).toHaveLength(0);
            hoisted.observations[`${CHEESE}:0:buy`] = fresh(111);
            fire();
            expect(tableRows()).toHaveLength(1);
        });

        it('beatenBy given is the recorded price', () => {
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(overbidPanel.silenceListing(11, { beatenBy: 80 })).toBe(true);
            // 90 is not better than 80 for a sell, so it stays silenced
            expect(tableRows()).toHaveLength(0);
            expect(overbidPanel.silenceListing(11, { beatenBy: 0 })).toBe(false);
            expect(overbidPanel.silenceListing(11, { beatenBy: 'x' })).toBe(false);
        });

        it("a reprice of the player's own listing clears the silence", () => {
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            overbidPanel.silenceListing(11);
            hoisted.listings = [listing({ id: 11, price: 99 })];
            fire();
            expect(overbidPanel.isListingSilenced(11)).toBe(false);
            expect(tableRows()).toHaveLength(1);
        });

        it('a closed or cancelled listing is pruned from memory and storage', async () => {
            setup();
            overbidPanel.silenceListing(11);
            overbidPanel.silenceListing(12);
            await flush();
            expect(Object.keys(hoisted.store[KEY]).sort()).toEqual(['11', '12']);
            hoisted.listings = hoisted.listings.map((l) =>
                l.id === 11 ? { ...l, status: '/market_listing_status/cancelled' } : l
            );
            fire();
            await flush();
            expect(overbidPanel.isListingSilenced(11)).toBe(false);
            expect(Object.keys(hoisted.store[KEY])).toEqual(['12']);
        });

        it('unknown, inactive and malformed ids return false; an unbeaten listing is held', () => {
            setup();
            expect(overbidPanel.silenceListing(999)).toBe(false);
            expect(overbidPanel.silenceListing(null)).toBe(false);
            expect(overbidPanel.silenceListing(undefined)).toBe(false);
            expect(overbidPanel.silenceListing('')).toBe(false);
            hoisted.listings = [...hoisted.listings, listing({ id: 20, itemHrid: SWORD, price: 50 })];
            hoisted.observations[`${SWORD}:0:sell`] = fresh(60); // not beaten
            expect(overbidPanel.silenceListing(20)).toBe(true);
            expect(overbidPanel.isListingSilenced(20)).toBe(true);
            hoisted.listings = hoisted.listings.map((l) =>
                l.id === 11 ? { ...l, status: '/market_listing_status/filled' } : l
            );
            expect(overbidPanel.silenceListing(11)).toBe(false);
            expect(overbidPanel.unsilenceListing(999)).toBe(false);
        });

        it('a listing not overbid can be silenced with beatenBy, so a later overbid at that price stays quiet', () => {
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(100);
            fire();
            expect(overbidPanel.silenceListing(11, { beatenBy: 90 })).toBe(true);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(tableRows()).toHaveLength(0);
        });

        it('an unbeaten listing is held; the first overbid is recorded quietly; only a better price alerts, once', async () => {
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(100);
            fire();
            expect(overbidPanel.silenceListing(11)).toBe(true);
            await flush();
            expect(hoisted.store[KEY]['11'].beatenBy).toBeNull();
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            await flush();
            expect(tableRows()).toHaveLength(0);
            expect(hoisted.store[KEY]['11'].beatenBy).toBe(90);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(95);
            fire();
            expect(tableRows()).toHaveLength(0);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(85);
            fire();
            expect(tableRows()).toHaveLength(1);
            root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
            fire();
            expect(root()).toBeNull();
        });

        describe('automatic writes against another tab', () => {
            const other = (beatenBy) => ({ beatenBy, side: 'sell', ownPrice: 100, at: 777 });

            async function held(beatenBy) {
                hoisted.listings = [listing({ id: 11, price: 100 })];
                hoisted.observations[`${CHEESE}:0:sell`] = fresh(100);
                fire();
                overbidPanel.silenceListing(11, beatenBy === null ? {} : { beatenBy });
                await flush();
            }

            it('an expiry does not delete a silence another tab wrote since', async () => {
                await held(90);
                // Tab B silences the same listing against 80 after this tab last wrote
                hoisted.store[KEY] = { 11: other(80) };
                hoisted.observations[`${CHEESE}:0:sell`] = fresh(85);
                fire();
                await flush();
                expect(hoisted.store[KEY]['11']).toEqual(other(80));
                // Adopted: 85 is worse for a sell than 80, so it stays quiet
                expect(overbidPanel.silenced.get('11')).toEqual(other(80));
                expect(tableRows()).toHaveLength(0);
            });

            it('a matching record expires as before', async () => {
                await held(90);
                hoisted.observations[`${CHEESE}:0:sell`] = fresh(85);
                fire();
                await flush();
                expect(hoisted.store[KEY]['11']).toBeUndefined();
                expect(tableRows()).toHaveLength(1);
            });

            it('a first-overbid record racing a newer silence adopts the newer one', async () => {
                await held(null);
                hoisted.store[KEY] = { 11: other(70) };
                hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
                fire();
                await flush();
                expect(hoisted.store[KEY]['11']).toEqual(other(70));
                expect(overbidPanel.silenced.get('11')).toEqual(other(70));
            });
        });

        it('a stored null survives a reload', async () => {
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(100);
            fire();
            overbidPanel.silenceListing(11);
            await flush();
            overbidPanel.disable();
            await overbidPanel.initialize();
            expect(overbidPanel.isListingSilenced(11)).toBe(true);
            expect(overbidPanel.silenced.get('11').beatenBy).toBeNull();
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(tableRows()).toHaveLength(0);
            expect(overbidPanel.silenced.get('11').beatenBy).toBe(90);
        });

        it('persists across a new panel instance and does not announce again', async () => {
            setup();
            overbidPanel.silenceListing(11);
            await flush();
            expect(hoisted.store[KEY]['11']).toMatchObject({ beatenBy: 90, side: 'sell', ownPrice: 100 });
            overbidPanel.disable();
            expect(overbidPanel.silenced.size).toBe(0);
            hoisted.listings = [listing({ id: 11, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            await overbidPanel.initialize();
            expect(overbidPanel.isListingSilenced(11)).toBe(true);
            fire();
            expect(tableRows()).toHaveLength(0);
        });

        it("another character does not get the first one's silences", async () => {
            setup();
            overbidPanel.silenceListing(11);
            await flush();
            overbidPanel.disable();
            hoisted.characterId = 'c2';
            hoisted.listings = [listing({ id: 11, price: 100 })];
            await overbidPanel.initialize();
            expect(overbidPanel.isListingSilenced(11)).toBe(false);
            fire();
            expect(tableRows()).toHaveLength(1);
            expect(hoisted.store['overbidPanel_silenced_c2']).toBeUndefined();
        });

        it('a silence read that resolves after a character switch is not applied to the new one', async () => {
            overbidPanel.disable();
            let release;
            hoisted.storageGet = (key) =>
                key.startsWith('overbidPanel_silenced_')
                    ? new Promise((resolve) => (release = resolve))
                    : (hoisted.store[key] ?? []);
            const starting = overbidPanel.initialize();
            await flush();
            overbidPanel.disable();
            hoisted.characterId = 'c2';
            release({ 11: { beatenBy: 90, side: 'sell', ownPrice: 100, at: 1 } });
            await starting;
            expect(overbidPanel.silenced.size).toBe(0);
        });

        it('a malformed stored record is ignored', async () => {
            overbidPanel.disable();
            hoisted.store[KEY] = [1, 2];
            await overbidPanel.initialize();
            expect(overbidPanel.silenced.size).toBe(0);
            overbidPanel.disable();
            hoisted.listings = [listing({ id: 6, price: 10 })];
            hoisted.store[KEY] = { 5: { beatenBy: 'x' }, 6: { beatenBy: 9, side: 'sell', ownPrice: 10 } };
            await overbidPanel.initialize();
            expect([...overbidPanel.silenced.keys()]).toEqual(['6']);
        });

        it('exposes the three methods on the export, and the market library exports the panel', async () => {
            for (const name of ['silenceListing', 'unsilenceListing', 'isListingSilenced']) {
                expect(typeof overbidPanel[name]).toBe('function');
            }
            const { readFileSync } = await import('node:fs');
            expect(readFileSync('src/libraries/market.js', 'utf8')).toMatch(/^\s+overbidPanel,$/m);
        });
    });

    describe('probably overbid', () => {
        const SWORD = '/items/sword';
        const closeX = () => root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
        const old = (price, minutes = 58) => ({ price, timestamp: NOW - minutes * 60_000 });
        const ids = (selector) => [...root().querySelectorAll(`${selector} tbody tr`)].map((r) => r.dataset.listingId);
        const openByTab = async () => {
            const container = document.createElement('div');
            const native = document.createElement('button');
            native.setAttribute('role', 'tab');
            container.appendChild(native);
            document.body.appendChild(container);
            hoisted.tabs = container;
            overbidPanel.disable();
            await overbidPanel.initialize();
            container.querySelector('[data-mwi-overbid-tab="true"]').click();
        };

        it('mixed: fresh rows in the main table, old ones in a second group with their age, unknown named', () => {
            hoisted.listings = [
                listing({ id: 1, price: 100 }),
                listing({ id: 2, itemHrid: SWORD, enhancementLevel: 3, price: 100 }),
                listing({ id: 3, itemHrid: SWORD, enhancementLevel: 3, isSell: false, price: 10 }),
                listing({ id: 4, itemHrid: SWORD, enhancementLevel: 5, price: 100 }),
            ];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            hoisted.observations[`${SWORD}:3:sell`] = old(90);
            hoisted.observations[`${SWORD}:3:buy`] = old(20, 125);
            fire();
            expect(ids('[data-overbid-table]')).toEqual(['1']);
            expect(ids('[data-overbid-probable-table]')).toEqual(['2', '3']);
            expect(root().textContent).toContain('Probably overbid');
            expect([...root().querySelectorAll('[data-overbid-age]')].map((c) => c.textContent)).toEqual([
                '58m old',
                '2h 5m old',
            ]);
            root().querySelector('[data-overbid-note="unknown"]').click();
            expect(root().textContent).toContain(
                'No recent price data for sword +5 (sell), so it could not be checked.'
            );
            expect(root().textContent).toContain('Overbid table (1, 2 probable)');
        });

        it('only probable rows: the pop-up stays away, a tab opens them, and an auto-opened panel closes', async () => {
            hoisted.listings = [listing({ id: 1 })];
            hoisted.observations[`${CHEESE}:0:sell`] = old(90);
            fire();
            expect(root()).toBeNull();
            await openByTab();
            expect(ids('[data-overbid-probable-table]')).toEqual(['1']);
            expect(root().querySelector('[data-overbid-table]')).toBeNull();
            expect(root().textContent).not.toContain('Nothing is undercut');
            // Fresh then ageing: the auto-opened panel closes, as before
            overbidPanel.disable();
            document.body.innerHTML = '';
            await overbidPanel.initialize();
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(root()).not.toBeNull();
            vi.advanceTimersByTime(MAX + 10_000);
            expect(root()).toBeNull();
        });

        it('a probable row neither dismisses nor resets a dismissal', () => {
            hoisted.listings = [listing({ id: 1 })];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            closeX();
            // The figure ages into probable, then is seen fresh and still beaten: still the same news
            vi.advanceTimersByTime(MAX + 10_000);
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(root()).toBeNull();
            // A probable row existing next to a dismissed fresh one does not pop it open either
            hoisted.listings = [listing({ id: 1 }), listing({ id: 2, enhancementLevel: 2 })];
            hoisted.observations[`${CHEESE}:2:sell`] = old(90);
            fire();
            expect(root()).toBeNull();
        });

        it('hiding a probable row works by the same key and is not a dismissal', () => {
            hoisted.listings = [
                listing({ id: 1 }),
                listing({ id: 2, enhancementLevel: 2 }),
                listing({ id: 3, enhancementLevel: 2, price: 120 }),
            ];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            hoisted.observations[`${CHEESE}:2:sell`] = old(90);
            fire();
            expect(ids('[data-overbid-probable-table]')).toEqual(['2', '3']);
            root().querySelector('[data-overbid-probable-table] [data-overbid-hide]').click();
            expect(root().querySelector('[data-overbid-probable-table]')).toBeNull();
            expect(root().textContent).toContain('Overbid table (1, 2 hidden)');
            expect(root().querySelector('[data-overbid-toggle-hidden]').textContent).toBe('Show hidden (2)');
            // Showing hidden draws them dimmed in the probable group, where unhide brings them back
            root().querySelector('[data-overbid-toggle-hidden]').click();
            expect(ids('[data-overbid-probable-table]')).toEqual(['2', '3']);
            expect(root().querySelectorAll('[data-overbid-probable-table] [data-overbid-hidden]')).toHaveLength(2);
            root().querySelector('[data-overbid-unhide]').click();
            expect(root().querySelector('[data-overbid-toggle-hidden]')).toBeNull();
            expect(ids('[data-overbid-probable-table]')).toEqual(['2', '3']);
        });

        it('all hidden with a probable group: the open panel stays and says everything is hidden', async () => {
            hoisted.listings = [listing({ id: 1 })];
            hoisted.observations[`${CHEESE}:0:sell`] = old(90);
            fire();
            await openByTab();
            root().querySelector('[data-overbid-hide]').click();
            expect(root().textContent).toContain('All overbid items are hidden.');
            expect(root().querySelector('[data-overbid-probable-table]')).toBeNull();
        });

        it('the explanations stay behind their labels until pressed, and stay open through a redraw', async () => {
            hoisted.listings = [listing({ id: 1 }), listing({ id: 2, itemHrid: SWORD, price: 100 })];
            hoisted.observations[`${CHEESE}:0:sell`] = old(90);
            fire();
            await openByTab();
            const label = (id) => root().querySelector(`[data-overbid-note="${id}"]`);
            const shown = () =>
                ['No recent price data', 'older than 15 minutes'].map((t) => root().textContent.includes(t));
            expect(label('unknown').textContent).toBe('1 not checked ⓘ');
            expect(label('unknown').title).toContain('No recent price data for sword (sell)');
            expect(shown()).toEqual([false, false]);

            label('unknown').click();
            expect(shown()).toEqual([true, false]);
            // A real button, reached and pressed by keyboard, that keeps the focus over the redraw
            expect(label('unknown').tagName).toBe('BUTTON');
            expect(document.activeElement).toBe(label('unknown'));
            label('probable').click();
            fire();
            expect(shown()).toEqual([true, true]);
            expect(label('probable').getAttribute('aria-expanded')).toBe('true');

            label('unknown').click();
            expect(shown()).toEqual([false, true]);
        });

        it('a figure from before the listing existed is named as unchecked, not probable', async () => {
            hoisted.listings = [listing({ id: 1, createdTimestamp: new Date(NOW - 10 * 60_000).toISOString() })];
            hoisted.observations[`${CHEESE}:0:sell`] = old(90);
            fire();
            await openByTab();
            expect(root().querySelector('[data-overbid-probable-table]')).toBeNull();
            root().querySelector('[data-overbid-note="unknown"]').click();
            expect(root().textContent).toContain('No recent price data for cheese (sell)');
        });

        it('lists a buy and a sell of one item, and names repeats once with a count', async () => {
            hoisted.listings = [
                listing({ id: 1, enhancementLevel: 1 }),
                listing({ id: 2, enhancementLevel: 1, price: 120 }),
                listing({ id: 3, enhancementLevel: 1, isSell: false, price: 10 }),
            ];
            await openByTab();
            root().querySelector('[data-overbid-note="unknown"]').click();
            expect(root().textContent).toContain('cheese +1 (sell) x2, cheese +1 (buy)');
        });
    });

    describe('the Overbid tab', () => {
        function strip() {
            const container = document.createElement('div');
            // The game's tab strips carry this role, which is what the panel's watcher keys on
            container.setAttribute('role', 'tablist');
            const native = document.createElement('button');
            native.setAttribute('role', 'tab');
            native.innerHTML = '<span class="TabsComponent_badge__x">My Listings</span>';
            container.appendChild(native);
            document.body.appendChild(container);
            hoisted.tabs = container;
            return container;
        }
        const tab = (container) => container.querySelector('[data-mwi-overbid-tab="true"]');
        const seen = () => document.body.textContent;

        it('is added to the marketplace strip once, as a clone of a native tab', async () => {
            const container = strip();
            await overbidPanel.disable();
            await overbidPanel.initialize();
            await Promise.resolve();
            expect(tab(container)).not.toBeNull();
            expect(tab(container).textContent).toBe('Overbid');
            expect(container.querySelectorAll('[data-mwi-overbid-tab="true"]')).toHaveLength(1);
        });

        describe('watcher filtering', () => {
            const flush = () => vi.advanceTimersByTimeAsync(0);

            /** A strip marked the way the game marks it, so the watcher's filter recognizes it. */
            function tablistStrip() {
                const container = strip();
                container.setAttribute('role', 'tablist');
                return container;
            }

            it('adds the tab when the tab strip is drawn after the panel started', async () => {
                const container = document.createElement('div');
                container.setAttribute('role', 'tablist');
                container.innerHTML =
                    '<button role="tab"><span class="TabsComponent_badge__x">My Listings</span></button>';
                hoisted.tabs = container;

                document.body.appendChild(container);
                await flush();

                expect(tab(container)).not.toBeNull();
            });

            it('adds the tab back when the strip re-renders its tabs', async () => {
                const container = tablistStrip();
                await overbidPanel.disable();
                await overbidPanel.initialize();
                tab(container).remove();

                container.appendChild(document.createElement('span'));
                await flush();

                expect(tab(container)).not.toBeNull();
            });

            it('does not look for the strip on an unrelated change', async () => {
                tablistStrip();
                await overbidPanel.disable();
                await overbidPanel.initialize();
                hoisted.tabLookups = 0;

                document.body.appendChild(document.createElement('div')).innerHTML =
                    '<span class="Chat_message__a">x</span>';
                await flush();

                expect(hoisted.tabLookups).toBe(0);
            });
        });

        it('opens the table with a nothing-beaten line, and is not a dismissal', async () => {
            const container = strip();
            overbidPanel.disable();
            await overbidPanel.initialize();
            expect(root()).toBeNull();
            tab(container).click();
            expect(root()).not.toBeNull();
            expect(root().textContent).toContain('Nothing is undercut or outbid right now');
            // Stays open through updates while nothing is beaten
            fire();
            expect(root()).not.toBeNull();
            // The automatic pop-up still works afterwards
            root().querySelector('.toolasha-minimize-btn').nextElementSibling.click();
            expect(root()).toBeNull();
            hoisted.listings = [listing()];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(root()).not.toBeNull();
        });

        it('opened before the hidden and silenced rows are read, it says it is checking, then answers', async () => {
            const container = strip();
            overbidPanel.disable();
            let release;
            const read = new Promise((resolve) => (release = resolve));
            hoisted.storageGet = () => read;
            const starting = overbidPanel.initialize();
            tab(container).click();
            expect(root().textContent).toContain('Checking your listings');
            expect(root().textContent).not.toContain('Nothing is undercut');
            release(null);
            await starting;
            expect(root().textContent).toContain('Nothing is undercut or outbid right now');
        });

        it('toggles: a second click closes it as a dismissal, a minimized panel is expanded instead', async () => {
            const container = strip();
            overbidPanel.disable();
            await overbidPanel.initialize();
            hoisted.listings = [listing()];
            hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
            fire();
            expect(root()).not.toBeNull();
            // Minimized: the tab expands it
            root().querySelector('.toolasha-minimize-btn').click();
            expect(root().dataset.minimized).toBe('true');
            tab(container).click();
            expect(root().dataset.minimized).toBe('false');
            // Open and showing: the tab closes it
            tab(container).click();
            expect(root()).toBeNull();
            // That counts as pressing X: the same beaten listing does not pop back up
            fire();
            expect(root()).toBeNull();
            // Clicking again opens it
            tab(container).click();
            expect(root()).not.toBeNull();
        });

        it('notes listings whose price data is old or missing', async () => {
            const container = strip();
            overbidPanel.disable();
            await overbidPanel.initialize();
            hoisted.listings = [listing()];
            tab(container).click();
            root().querySelector('[data-overbid-note="unknown"]').click();
            expect(root().textContent).toContain('No recent price data for cheese (sell), so it could not be checked.');
            expect(seen()).toContain('Nothing is undercut or outbid right now');
        });

        it('is removed from every strip it was added to on disable', async () => {
            const first = strip();
            overbidPanel.disable();
            await overbidPanel.initialize();
            const second = strip();
            document.body.appendChild(document.createElement('div'));
            await vi.advanceTimersByTimeAsync(100);
            expect(tab(first)).not.toBeNull();
            expect(tab(second)).not.toBeNull();
            overbidPanel.disable();
            expect(tab(first)).toBeNull();
            expect(tab(second)).toBeNull();
        });

        it('is removed on disable', async () => {
            const container = strip();
            overbidPanel.disable();
            await overbidPanel.initialize();
            expect(tab(container)).not.toBeNull();
            overbidPanel.disable();
            expect(tab(container)).toBeNull();
        });
    });

    it('cleanup removes the panel and every subscription', () => {
        hoisted.listings = [listing()];
        hoisted.observations[`${CHEESE}:0:sell`] = fresh(90);
        fire();
        overbidPanel.disable();
        expect(root()).toBeNull();
        // Only the once-only login watch outlives a teardown, by design
        for (const [event, list] of Object.entries(hoisted.handlers)) {
            expect(list).toHaveLength(event === 'character_initialized' ? 1 : 0);
        }
        expect(hoisted.marketHandlers).toEqual([]);
    });

    it('a character switch tears it down', () => {
        hoisted.handlers.character_switching.forEach((fn) => fn());
        expect(hoisted.handlers.character_switching).toEqual([]);
        expect(hoisted.marketHandlers).toEqual([]);
    });
});
