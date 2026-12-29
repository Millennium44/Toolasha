/**
 * Random runs of queue changes, fills, price moves, drops, reconnects and sleeps over the real queue, labyrinth
 * and undercut alerts. A reconnect happens in the app's order: connection-state turns connected first, then
 * data-manager installs the login's data. Rules: what stopped while disconnected is still told, and a listing
 * the server no longer has is never announced as undercut.
 */

import { describe, test, vi, expect, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => {
    const emitter = () => {
        const m = new Map();
        return {
            m,
            on: (e, f) => m.set(e, [...(m.get(e) || []), f]),
            off: (e, f) =>
                m.set(
                    e,
                    (m.get(e) || []).filter((x) => x !== f)
                ),
            emit: (e, d) => (m.get(e) || []).slice().forEach((f) => f(d)),
        };
    };
    const ws = emitter();
    const dm = emitter();
    const api = emitter();
    const game = {
        ws,
        dm,
        api,
        charId: 'A',
        actions: [],
        listings: [],
        prices: {},
        priceAt: 0,
        settings: {},
        toasts: [],
    };
    return game;
});

vi.mock('../../core/websocket.js', () => ({
    default: { on: h.ws.on, off: h.ws.off, onSocketEvent: (e, f) => h.ws.on(`sock:${e}`, f), offSocketEvent: () => {} },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (k, d) => (k in h.settings ? h.settings[k] : d),
        getSettingValue: (k, d) => (k in h.settings ? h.settings[k] : d),
        onSettingChange: () => () => {},
        onAnySettingChange: () => () => {},
        isSettingsReloading: () => false,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: h.dm.on,
        off: h.dm.off,
        getCurrentActions: () => h.actions,
        getCurrentCharacterId: () => h.charId,
        getCurrentCharacterName: () => h.charId,
        getMarketListings: () => h.listings,
        getItemDetails: (x) => ({ name: x }),
        getActionDetails: (x) => ({ name: x, type: x.includes('labyrinth') ? '/action_types/labyrinth' : 'x' }),
        get characterData() {
            return { labyrinth: null };
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: h.api.on,
        off: h.api.off,
        CACHE_DURATION: 15 * 60 * 1000,
        getPrice: (i) => h.prices[i] || null,
        pricePatchs: {},
        get lastFetchTimestamp() {
            return h.priceAt;
        },
    },
}));
vi.mock('../market/mooket/market-history-api.js', () => ({ default: { fetchHistory: async () => [] } }));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    clampToBand: (p) => p,
}));
vi.mock('../../utils/toast.js', () => ({
    showToast: (m) => {
        h.toasts.push({ m });
        return {};
    },
}));
vi.mock('./notice-log.js', () => ({ appendNotice: () => {} }));

import connectionState from '../../core/connection-state.js';
import notificationService from './notification-service.js';
import empty from './empty-queue-notification.js';
import lab from './labyrinth-run-alerts.js';
import undercut from './market-undercut-alerts.js';

let seed = 1;
const rnd = (n) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
};

const labRoom = () => ({ id: rnd(1e9), actionHrid: '/actions/labyrinth/x', ordinal: 0 });
const craft = () => ({ id: rnd(1e9), actionHrid: '/actions/crafting/x', ordinal: 0 });

async function run(s) {
    seed = s;
    vi.setSystemTime(1_700_000_000_000);
    notificationService.reset();
    empty.disable();
    lab.disable();
    undercut.disable();
    h.settings = {
        notifiEmptyAction: true,
        notifications_labyrinthRunFinished: true,
        notifications_marketListingUndercut: true,
    };
    h.toasts = [];
    h.charId = 'A';
    let online = true;
    connectionState.setConnected('t');
    let server = rnd(2) ? [craft()] : rnd(2) ? [labRoom()] : [];
    h.actions = [...server];
    let listings = [{ id: 1, itemHrid: 'i', price: 100, isSell: true, status: '/market_listing_status/active' }];
    h.listings = [...listings];
    h.prices = { i: { ask: 100, bid: 1 } };
    h.priceAt = Date.now();
    await empty.initialize();
    await lab.initialize();
    await undercut.initialize();
    const log = [];
    const bad = [];
    let hadQueue = server.length > 0;
    let inLab = server.some((a) => a.actionHrid.includes('lab'));
    let emptyOwed = false;
    let labOwed = false;
    const count = (re) => h.toasts.filter((t) => re.test(t.m)).length;
    const settle = async () => {
        await vi.advanceTimersByTimeAsync(5);
    };
    const serverChanged = () => {
        const nowEmpty = server.length === 0;
        const nowLab = server.some((a) => a.actionHrid.includes('lab'));
        // what the client saw
        hadQueue = h.actions.length > 0;
        inLab = h.actions.some((a) => a.actionHrid.includes('lab'));
        if (nowEmpty && hadQueue) emptyOwed = true;
        if (!nowEmpty) emptyOwed = false;
        if (inLab && !nowLab) labOwed = true;
        if (nowLab) labOwed = false;
        hadQueue = !nowEmpty;
        inLab = nowLab;
    };
    for (let step = 0; step < 40; step++) {
        const e = rnd(8);
        if (e <= 2) {
            server = e === 0 ? [] : e === 1 ? [craft()] : [labRoom()];
            if (online) serverChanged();
            else if (server.length) emptyOwed = labOwed = false;
            log.push(`queue ${server.map((a) => a.actionHrid)} online=${online}`);
            if (online) {
                h.actions = [...server];
                h.ws.emit('actions_updated', { endCharacterActions: [] });
            }
        } else if (e === 3 && online) {
            online = false;
            connectionState.setDisconnected('socket_close', {}, null);
            log.push('drop');
        } else if (e === 4 && !online) {
            online = true;
            serverChanged();
            h.ws.emit('init_character_data', { character: { id: h.charId }, characterActions: [...server] });
            // connection-state's own listener flips to connected first, data-manager installs after
            await Promise.resolve();
            h.actions = [...server];
            h.listings = [...listings];
            h.dm.emit('character_initialized', {});
            log.push('reconnect');
        } else if (e === 5) {
            // listing fills
            listings = [];
            log.push(`filled online=${online}`);
            if (online) {
                h.listings = [];
                h.dm.emit('market_listings_updated', {});
            }
        } else if (e === 6) {
            const ask = rnd(2) ? 90 : 100;
            h.prices = { i: { ask, bid: 1 } };
            h.priceAt = Date.now();
            log.push(`price ${ask}`);
            h.api.emit('x');
        } else if (e === 7) {
            const ms = [1000, 60_000, 11 * 60_000, 3600_000][rnd(4)];
            log.push(`sleep ${ms}`);
            await vi.advanceTimersByTimeAsync(ms);
        }
        // never announce an undercut of a listing the server no longer has
        const newest = h.toasts.at(-1);
        if (newest && /undercut/.test(newest.m) && listings.length === 0 && !newest.checked)
            bad.push(['undercut-of-filled', s, step, log.slice(-8)]);
        if (newest) newest.checked = true;
        await settle();
        // empty queue and lab stop: told once, online, within this step
        if (online) {
            if (emptyOwed && count(/queue is empty/) === 0) bad.push(['empty-lost', s, step, log.slice(-6)]);
            if (labOwed && count(/labyrinth run has stopped/) === 0) bad.push(['lab-lost', s, step, log.slice(-6)]);
        }
        if (bad.length) return bad;
    }
    return bad;
}

describe('alerts across random reconnects', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    test('nothing is lost over a drop, and nothing gone is announced', async () => {
        const found = {};
        for (let s = 1; s <= 600; s++) {
            const bad = await run(s);
            for (const b of bad) if (!found[b[0]]) found[b[0]] = b;
        }
        expect(found).toEqual({});
    }, 60000);
});
