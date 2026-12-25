/**
 * Two or three unattended tabs on one character, each with its own reload delay and its own sessionStorage,
 * over 30 simulated days. A tab with a short delay can have its count reset by a slower peer, but the peer's
 * count then climbs to the cap, so the reloads stop for every combination the setting offers.
 */
import { test, expect, vi } from 'vitest';

const env = vi.hoisted(() => ({ tabs: [], cur: null }));
vi.mock('../../core/config.js', () => ({
    default: { getSettingValue: () => String(env.cur.delay), onSettingChange: () => () => {} },
}));
vi.mock('../../core/connection-state.js', () => ({
    default: { on: (e, cb) => (env.cur.conn[e] = cb), off: () => {}, isConnected: () => env.cur.connected },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { onSocketEvent: () => {}, offSocketEvent: () => {}, wasClosedByToolasha: () => false },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { on: () => {}, off: () => {}, getCurrentCharacterId: () => 'c' },
}));
vi.mock('../../utils/reload-countdown.js', () => ({
    addInteractionListeners: () => {},
    removeInteractionListeners: () => {},
    formatClock: () => '',
    setNoticeText: () => {},
    showReloadNotice: () => ({ element: { isConnected: true }, dismiss: () => {} }),
}));

const { default: proto } = await import('./takeover-auto-reload.js');
const Cls = proto.constructor;

function run(delays, horizonMs) {
    vi.useFakeTimers();
    vi.setSystemTime(1e9);
    let reloads = 0;
    let holder = null;
    env.tabs = delays.map((delay, i) => {
        const store = new Map();
        const tab = { i, delay, store, conn: {}, connected: false };
        tab.window = {
            sessionStorage: {
                getItem: (k) => store.get(k) ?? null,
                setItem: (k, v) => store.set(k, v),
                removeItem: (k) => store.delete(k),
            },
        };
        return tab;
    });
    const enter = (tab, fn) => {
        const prev = env.cur;
        env.cur = tab;
        globalThis.window = tab.window;
        globalThis.document = { querySelector: () => (tab.connected ? null : {}) };
        const timer = globalThis.setTimeout;
        globalThis.setTimeout = (cb, ms) => timer(() => enter(tab, cb), ms);
        try {
            return fn();
        } finally {
            globalThis.setTimeout = timer;
            env.cur = prev;
            if (prev) globalThis.window = prev.window;
        }
    };
    const load = (tab) => {
        tab.conn = {};
        const inst = new Cls();
        tab.inst = inst;
        for (const m of [
            '_fire',
            '_startStableTimer',
            '_onConnected',
            '_onDisconnected',
            '_readRecord',
            '_writeRecord',
            '_clearRecord',
        ]) {
            const orig = Cls.prototype[m];
            inst[m] = (...a) => enter(tab, () => orig.apply(inst, a));
        }
        inst._performReload = () => {
            if (reloads >= 50) return; // already a loop: stop simulating it
            reloads += 1;
            setTimeout(() => {
                enter(tab, () => inst.disable());
                load(tab);
            }, 1000);
        };
        const prevHolder = holder;
        holder = tab;
        tab.connected = true;
        enter(tab, () => inst.initialize());
        if (prevHolder && prevHolder !== tab) {
            prevHolder.connected = false;
            enter(prevHolder, () =>
                prevHolder.conn.disconnected({ reason: 'socket_close', event: { code: 1005, wasClean: true } })
            );
        }
    };
    env.tabs.forEach((tab, i) => setTimeout(() => load(tab), i * 60_000));
    vi.advanceTimersByTime(horizonMs);
    vi.clearAllTimers();
    vi.useRealTimers();
    return reloads;
}

test('tabs trading the character always stop reloading', () => {
    const opts = [5, 10, 15, 30, 60];
    const DAY = 864e5;
    let worst2 = [0];
    let worst3 = [0];
    for (const a of opts)
        for (const b of opts) {
            const n = run([a, b], 30 * DAY);
            if (n > worst2[0]) worst2 = [n, a, b];
            for (const c of opts) {
                const m = run([a, b, c], 30 * DAY);
                if (m > worst3[0]) worst3 = [m, a, b, c];
            }
        }
    // At most 3 for each tab that runs out, and a few resets of a faster one before that
    expect(worst2[0]).toBeLessThanOrEqual(9);
    expect(worst3[0]).toBeLessThanOrEqual(15);
});
