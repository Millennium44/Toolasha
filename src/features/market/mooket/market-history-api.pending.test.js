/**
 * Books that arrive while the reporting socket is missing or still connecting.
 *
 * They used to be dropped, so the first book(s) after a page load and after every reconnect never
 * reached the pool. They are now held (newest per item, bounded) and sent when the socket opens.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ market_pooledHistory: true, market_historySource: 'mooket2' }));
vi.mock('../../../core/config.js', () => ({
    default: { getSetting: (key) => settings[key] },
}));

const { default: marketHistoryAPI, PENDING_BOOKS_MAX } = await import('./market-history-api.js');

let sockets = [];

/** A socket that stays CONNECTING until the test opens it */
class SlowSocket {
    constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        this.listeners = {};
        sockets.push(this);
    }
    addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
    }
    close() {}
    send(payload) {
        this.sent.push(payload);
    }
    open() {
        this.readyState = 1;
        for (const fn of this.listeners.open || []) fn();
    }
    shut() {
        this.readyState = 3;
        for (const fn of this.listeners.close || []) fn();
    }
}

const hadLocation = 'location' in globalThis;
const originalLocation = globalThis.location;
const originalWebSocket = globalThis.WebSocket;

function on(hostname) {
    globalThis.location = { hostname };
}
const book = (itemHrid, extra = {}) => ({ marketItemOrderBooks: { itemHrid, orderBooks: [] }, ...extra });
const sentItems = (socket) => socket.sent.map((s) => JSON.parse(s).marketItemOrderBooks.itemHrid);

beforeEach(() => {
    sockets = [];
    settings.market_pooledHistory = true;
    settings.market_historySource = 'mooket2';
    globalThis.WebSocket = SlowSocket;
    globalThis.WebSocket.OPEN = 1;
    marketHistoryAPI.socket = null;
    marketHistoryAPI.reconnectTimer = null;
    marketHistoryAPI.notedTestServer = false;
    marketHistoryAPI.clearPending();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    on('www.milkywayidle.com');
});

afterEach(() => {
    marketHistoryAPI.disconnect();
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    if (hadLocation) globalThis.location = originalLocation;
    else delete globalThis.location;
    vi.restoreAllMocks();
});

describe('books that arrive before the socket is open', () => {
    test('a book reported while no socket exists is sent once the socket opens', () => {
        marketHistoryAPI.report(book('/items/cheese'));
        expect(sockets).toHaveLength(1);
        expect(sockets[0].sent).toHaveLength(0);

        sockets[0].open();

        expect(sentItems(sockets[0])).toEqual(['/items/cheese']);
    });

    test('a book reported while CONNECTING is sent on open, once', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese'));
        expect(sockets[0].sent).toHaveLength(0);

        sockets[0].open();
        sockets[0].open();

        expect(sentItems(sockets[0])).toEqual(['/items/cheese']);
    });

    test('two books for one item while connecting send only the newest', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese', { n: 1 }));
        marketHistoryAPI.report(book('/items/milk'));
        marketHistoryAPI.report(book('/items/cheese', { n: 2 }));
        sockets[0].open();

        expect(sentItems(sockets[0])).toEqual(['/items/milk', '/items/cheese']);
        expect(JSON.parse(sockets[0].sent[1]).n).toBe(2);
    });

    test('the buffer is capped, dropping the oldest', () => {
        marketHistoryAPI.connect();
        for (let i = 0; i < PENDING_BOOKS_MAX + 5; i += 1) marketHistoryAPI.report(book(`/items/i${i}`));
        sockets[0].open();

        const items = sentItems(sockets[0]);
        expect(items).toHaveLength(PENDING_BOOKS_MAX);
        expect(items[0]).toBe('/items/i5');
    });

    test('the time field is when the book was seen, not when it was sent', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese'));
        vi.advanceTimersByTime(5000);
        sockets[0].open();

        expect(JSON.parse(sockets[0].sent[0]).time).toBe(Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000));
    });

    test('disconnect clears the held books', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese'));
        marketHistoryAPI.disconnect();
        marketHistoryAPI.connect();
        sockets[1].open();

        expect(sockets[1].sent).toHaveLength(0);
    });

    test('a source switch drops the old pool books', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese'));
        settings.market_historySource = 'mooket1';
        marketHistoryAPI.report(book('/items/milk'));
        sockets[0].open();
        sockets[1].open();

        expect(sockets[0].sent).toHaveLength(0);
        expect(sentItems(sockets[1])).toEqual(['/items/milk']);
    });

    test('a socket that closes before opening keeps the books for the reconnect', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese'));
        sockets[0].shut();
        vi.advanceTimersByTime(30_000);
        expect(sockets).toHaveLength(2);
        sockets[1].open();

        expect(sentItems(sockets[1])).toEqual(['/items/cheese']);
    });

    test('the server dropping an idle open socket loses no book: the next book reconnects and is sent once', () => {
        marketHistoryAPI.connect();
        sockets[0].open();
        marketHistoryAPI.report(book('/items/milk'));
        expect(sentItems(sockets[0])).toEqual(['/items/milk']);

        sockets[0].shut(); // closed 1006 after about 60 s idle
        expect(marketHistoryAPI.socket).toBeNull();
        marketHistoryAPI.report(book('/items/cheese'));
        expect(sockets).toHaveLength(2);
        expect(sockets[1].sent).toHaveLength(0);

        sockets[1].open();
        expect(sentItems(sockets[1])).toEqual(['/items/cheese']);
        expect(sentItems(sockets[0])).toEqual(['/items/milk']);
    });

    test('the reconnect timer is cleared once it fires', () => {
        marketHistoryAPI.connect();
        sockets[0].shut();
        expect(marketHistoryAPI.reconnectTimer).not.toBeNull();
        vi.advanceTimersByTime(30_000);

        expect(marketHistoryAPI.reconnectTimer).toBeNull();
    });

    test('turning contributing off before the socket opens sends nothing', () => {
        marketHistoryAPI.connect();
        marketHistoryAPI.report(book('/items/cheese'));
        settings.market_pooledHistory = false;
        sockets[0].open();

        expect(sockets[0].sent).toHaveLength(0);
    });

    test('on the test server nothing is buffered or sent', () => {
        on('test.milkywayidle.com');
        marketHistoryAPI.report(book('/items/cheese'));

        expect(sockets).toHaveLength(0);
        expect(marketHistoryAPI.pendingBooks.size).toBe(0);
    });
});
