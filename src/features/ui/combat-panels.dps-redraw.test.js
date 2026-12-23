/**
 * @vitest-environment happy-dom
 *
 * The DPS panel keeps its rows between redraws and writes only what changed. Recorded fights are replayed
 * through the real trackers, and after every message the kept panel has to read exactly as one built from
 * nothing does, hover titles included.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import five from '../../utils/__fixtures__/combat-five.json';
import party from '../../utils/__fixtures__/combat-party.json';

const listeners = vi.hoisted(() => ({}));
const env = vi.hoisted(() => ({ settings: {}, characterId: 'c1', battle: null, saved: new Map() }));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key, fallback) => env.settings[key] ?? fallback ?? false,
        getSettingValue: (key, fallback) => fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [],
        getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: {} }),
        getCurrentCharacterId: () => env.characterId,
        getCurrentCharacterName: () => null,
        getCurrentCharacterGameMode: () => 'standard',
        get battleData() {
            return env.battle;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] ||= new Set()).add(handler),
        off: (type, handler) => listeners[type]?.delete(handler),
        onSocketEvent: () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLatestData: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        getJSON: async () => null,
        setJSON: async () => {},
        get: async (key, store, fallback) => env.saved.get(key) ?? fallback ?? null,
        set: async (key, value) => {
            env.saved.set(key, structuredClone(value));
            return true;
        },
        delete: async (key) => env.saved.delete(key),
        isQuotaExceeded: () => false,
    },
}));

const tracker = await import('../../features/combat/damage-tracker.js');
const combatDPS = (await import('../../features/combat/combat-dps.js')).default;
const kept = (await import('./combat-panels.js')).dpsPanel;
// A second copy of the module, with rows of its own, reopened before every comparison
const fresh = (await import('./combat-panels.js?fresh')).dpsPanel;

const PLAYER_ROW = 'per-ability breakdown';
const ENEMY_ROW = 'used against it';
let clockAt = Date.parse('2026-09-12T00:00:00Z');

const rowsTitled = (panel, title) => [...panel.bodyEl.children].filter((row) => row.title.includes(title));

/** Open every closed player or enemy row, one redraw at a time */
function openRows(panel, title) {
    for (;;) {
        const closed = rowsTitled(panel, title).find((row) => row.textContent.startsWith('▶'));
        if (!closed) return;
        closed.click();
    }
}

/**
 * One redraw of the kept panel, against one built from nothing.
 * @param {string[]} open - Which kinds of row to hold open
 */
function compare(open = []) {
    kept.refresh();
    fresh.hide({ remember: false });
    fresh.show({ remember: false });
    for (const title of open) {
        openRows(kept, title);
        openRows(fresh, title);
    }
    expect(kept.bodyEl.innerHTML).toBe(fresh.bodyEl.innerHTML);
}

function send(tick) {
    clockAt += 700;
    vi.setSystemTime(clockAt);
    for (const handler of listeners[tick.type] || []) handler(structuredClone(tick.payload));
    if (tick.type === 'new_battle') env.battle = tick.payload;
}

function replay(recording, open, every = 1) {
    recording.ticks.forEach((tick, index) => {
        send(tick);
        if (index % every === 0) compare(open);
    });
    compare(open);
}

beforeEach(() => {
    vi.useFakeTimers();
    env.settings = {};
    env.characterId = 'c1';
    env.battle = null;
    env.saved.clear();
    tracker.default.initialize();
    combatDPS.initialize();
    kept.show({ remember: false });
    fresh.show({ remember: false });
});

afterEach(() => {
    kept.hide({ remember: false });
    fresh.hide({ remember: false });
    combatDPS.disable?.();
    combatDPS.cleanup?.();
    tracker.default.cleanup();
    tracker.setFilterNonDamaging(true);
    vi.useRealTimers();
});

describe('a kept DPS panel reads as a fresh one', () => {
    test('rows closed', () => replay(party, [], 3), 60_000);
    test('players open', () => replay(five, [PLAYER_ROW], 3), 60_000);
    test('players and enemies open', () => replay(party, [PLAYER_ROW, ENEMY_ROW], 5), 60_000);

    test('through a filter change, a setting, Reset, another zone and another character', () => {
        const open = [PLAYER_ROW, ENEMY_ROW];
        const half = { ticks: five.ticks.slice(0, 60) };
        replay(half, open, 20);

        tracker.setFilterNonDamaging(false);
        compare(open);
        env.settings.partyLint_live = false;
        compare(open);
        env.settings.partyLint_live = true;

        tracker.resetDamageTracker();
        compare(open);
        replay(half, open, 20);

        // Another zone: the same party under a new start time
        replay(party, open, 40);

        // Another character: every tracker torn down and started again
        tracker.default.cleanup();
        env.characterId = 'c2';
        env.battle = null;
        tracker.default.initialize();
        compare(open);
        replay(half, open, 20);
    }, 60_000);
});

describe('a kept DPS panel over a restored run', () => {
    test('takes up the saved figures after a reload', async () => {
        const open = [PLAYER_ROW, ENEMY_ROW];
        const ticks = five.ticks.slice(0, 80);
        replay({ ticks }, open, 40);

        // The page reloads: the run is saved on the way out and read back before the next battle statement
        tracker.default.cleanup();
        env.battle = null;
        tracker.default.initialize();
        await vi.advanceTimersByTimeAsync(0);
        compare(open);
        send(ticks.filter((tick) => tick.type === 'new_battle').at(-1));

        expect(tracker.damageBreakdown().restored).not.toBeNull();
        compare(open);
        expect(rowsTitled(kept, PLAYER_ROW).length).toBeGreaterThan(0);
    }, 60_000);
});

describe('what a redraw leaves alone', () => {
    const feed = (count) => five.ticks.slice(0, count).forEach(send);

    test('rows that did not change stay the same nodes, and nothing is written with nothing new', () => {
        feed(80);
        kept.refresh();
        openRows(kept, PLAYER_ROW);
        const before = [...kept.bodyEl.querySelectorAll('*')];
        const observer = new MutationObserver(() => {});
        observer.observe(kept.bodyEl, { subtree: true, childList: true, characterData: true, attributes: true });

        kept.refresh();
        expect(observer.takeRecords()).toEqual([]);

        // The clock moves: the wall-clock figures are written, the table's rows stay put
        clockAt += 60_000;
        vi.setSystemTime(clockAt);
        const rows = rowsTitled(kept, PLAYER_ROW);
        kept.refresh();
        expect(rowsTitled(kept, PLAYER_ROW)).toEqual(rows);
        rows.forEach((row, index) => expect(rowsTitled(kept, PLAYER_ROW)[index]).toBe(row));
        const gone = before.filter((node) => !kept.bodyEl.contains(node));
        expect(gone.length).toBeLessThan(before.length / 2);
        observer.disconnect();
    });

    test('a folded panel is not drawn, and is drawn as it unfolds', () => {
        feed(40);
        kept.refresh();
        kept.minimizeCtl.setCollapsed(true);
        const folded = kept.bodyEl.innerHTML;
        five.ticks.slice(40, 120).forEach(send);
        kept.refresh();
        expect(kept.bodyEl.innerHTML).toBe(folded);

        kept.minimizeCtl.setCollapsed(false);
        expect(kept.bodyEl.innerHTML).not.toBe(folded);
        compare();
    });
});
