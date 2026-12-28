/**
 * @vitest-environment happy-dom
 *
 * The sidebar count of runs the loot log has not saved, driven through the events it listens to.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const game = vi.hoisted(() => ({
    charId: 'c1',
    actions: [],
    settings: {},
    listeners: new Map(),
    socket: new Map(),
    store: new Map(),
    writeListeners: new Set(),
    quota: false,
    failWrites: false,
    gate: null,
    updates: 0,
    fromInitialized: true,
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: (key) => game.settings[key] } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.charId,
        getCurrentActions: () => [...game.actions],
        isFromInitializedCharacter: () => game.fromInitialized,
        on: (event, fn) => {
            if (!game.listeners.has(event)) game.listeners.set(event, new Set());
            game.listeners.get(event).add(fn);
        },
        off: (event, fn) => game.listeners.get(event)?.delete(fn),
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, fn) => {
            if (!game.socket.has(type)) game.socket.set(type, new Set());
            game.socket.get(type).add(fn);
        },
        off: (type, fn) => game.socket.get(type)?.delete(fn),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (game.store.has(key) ? structuredClone(game.store.get(key)) : fallback),
        set: async (key, value) => {
            game.store.set(key, structuredClone(value));
            return true;
        },
        delete: async (key) => game.store.delete(key),
        getMany: async (keys) => new Map(keys.map((key) => [key, structuredClone(game.store.get(key) ?? null)])),
        tryGetAllKeys: async () => [...game.store.keys()],
        isQuotaExceeded: () => game.quota,
        onWrite: (fn) => {
            game.writeListeners.add(fn);
            return () => game.writeListeners.delete(fn);
        },
        update: async (key, mutate) => {
            game.updates += 1;
            if (game.gate) await game.gate;
            if (game.failWrites) return null;
            const current = game.store.has(key) ? structuredClone(game.store.get(key)) : undefined;
            const next = mutate(current, current !== undefined);
            if (next === undefined) return { written: false, value: current };
            game.store.set(key, structuredClone(next));
            return { written: true, value: next };
        },
    },
}));
import domObserver from '../../core/dom-observer.js';
import lootLogUnsaved, { hoverText } from './loot-log-unsaved.js';
import lootLogHistory from './loot-log-history.js';

const KEY = 'toolasha_local_lootLogUnsaved_c1';
const HOUR_KEY = 'lootLogRec_c1_2026-12-27T10';
/** What a sync pull does: the rows are on disk, then the commit is announced */
function pull(rows, key = HOUR_KEY) {
    game.store.set(key, rows);
    storageWrite({ storeName: 'lootLogHistory', keys: [key], origin: 'commit' });
}
const START = Date.parse('2026-12-27T10:00:00.000Z');

/** An action as the queue carries it */
const action = (id, ordinal, extra = {}) => ({
    id,
    actionHrid: '/actions/combat/fly',
    partyID: 0,
    ordinal,
    isDone: false,
    primaryItemHash: '',
    ...extra,
});

/** A loot log row as the game sends it */
const row = (id, start, end = start) => ({
    startTime: new Date(start).toISOString(),
    endTime: new Date(end).toISOString(),
    characterActionId: id,
    actionHrid: '/actions/combat/fly',
    difficultyTier: 0,
    primaryItemHash: '',
    secondaryItemHash: '',
    actionCount: 3,
    partyId: 0,
    drops: { '/items/coin': 10 },
    xpGains: {},
    totalActiveMillis: 1000,
});

const navLink = (icon, label, extra = '') => `
    <div class="NavigationBar_navigationLink__3eAHA ${extra}">
        <div class="NavigationBar_nav__3uuUl">
            <svg><use href="/static/media/misc_sprite.svg#${icon}"></use></svg>
            <div class="NavigationBar_contentContainer__1x6WS">
                <div class="NavigationBar_textContainer__7TdaI">
                    <span class="NavigationBar_label__1uH-y">${label}</span>
                </div>
            </div>
        </div>
    </div>`;

const sidebar = () =>
    `<div class="NavigationBar_navigationLinks__1XSSb">${navLink('tasks', 'Tasks')}` +
    `${navLink('loot_tracker', '掉落与经验记录')}</div>`;

const flush = async () => {
    for (let i = 0; i < 3; i += 1) {
        await lootLogUnsaved.session?.chain;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
};

const emit = (event, data) => [...(game.listeners.get(event) || [])].forEach((fn) => fn(data));
const openLog = (lootLog = []) =>
    [...(game.socket.get('loot_log_updated') || [])].forEach((fn) => fn({ type: 'loot_log_updated', lootLog }, {}));
const storageWrite = (write) => [...game.writeListeners].forEach((fn) => fn(write));

/** Make `id` the running action, as an `actions_updated` does */
async function run(id, extra) {
    vi.setSystemTime(Date.now() + 60_000);
    game.actions = [action(id, 1, extra)];
    emit('actions_updated', { endCharacterActions: game.actions });
    await flush();
}

const badges = () => [...document.querySelectorAll('.mwi-loot-unsaved')];
const badge = () => badges()[0] ?? null;

async function start() {
    await lootLogUnsaved.initialize();
    await flush();
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    Object.assign(game, {
        charId: 'c1',
        actions: [action(100, 1)],
        settings: { lootLogUnsavedCount: true, lootLogHistory: true },
        quota: false,
        failWrites: false,
        gate: null,
        updates: 0,
        fromInitialized: true,
    });
    game.store.clear();
    game.listeners.clear();
    game.socket.clear();
    game.writeListeners.clear();
    document.body.innerHTML = sidebar();
    domObserver.start();
});

afterEach(() => {
    lootLogUnsaved.disable();
    vi.useRealTimers();
});

describe('counting runs', () => {
    test('shows nothing until another run starts', async () => {
        await start();
        expect(badge()).toBeNull();
        await run(101);
        expect(badge().textContent).toBe('1');
        expect(badge().title).toBe('At least 1 run since counting started.');
        // Found by icon, under a Chinese label, after the label
        expect(badge().parentElement.className).toContain('NavigationBar_textContainer');
        expect(badge().previousElementSibling.textContent).toBe('掉落与经验记录');
        expect(badges()).toHaveLength(1);
    });

    test('counts an interrupted action again when it resumes', async () => {
        await start();
        await run(200);
        await run(100);
        await run(200);
        await run(100);
        expect(badge().textContent).toBe('4');
    });

    test('ignores ticks, progress and queued additions of the running action', async () => {
        await start();
        const writes = game.updates;
        for (let i = 0; i < 30; i += 1) emit('action_completed', { endCharacterAction: action(100, 1) });
        game.actions = [action(100, 1), action(101, 2), action(102, 3)];
        emit('actions_updated', {});
        await flush();
        // One write, to remember what is queued
        expect(game.updates).toBe(writes + 1);
        expect(badge()).toBeNull();
    });

    test('a queued action removed while watching is not a run', async () => {
        game.actions = [action(100, 1), action(101, 2)];
        await start();
        game.actions = [action(100, 1)];
        emit('actions_updated', {});
        await flush();
        lootLogUnsaved.disable();
        await start();
        expect(badge()).toBeNull();
    });

    test('goes by queue order: a party action runs ahead of a lower ordinal, going idle counts nothing', async () => {
        await start();
        game.actions = [action(300, -4294967077), action(301, 0, { partyID: 7 })];
        emit('actions_updated', {});
        await flush();
        expect(game.store.get(KEY).runId).toBe('301');
        expect(badge().textContent).toBe('1');

        game.actions = [];
        emit('actions_updated', {});
        await flush();
        expect(badge().textContent).toBe('1');
        await run(302);
        expect(badge().textContent).toBe('2');
    });

    test('a first action after an idle first load is a run', async () => {
        game.actions = [];
        await start();
        await run(101);
        expect(badge().textContent).toBe('1');
    });

    test('turns orange from 15 and caps at 20+ with the warning', async () => {
        await start();
        for (let i = 1; i <= 14; i += 1) await run(100 + i);
        expect(badge().classList.contains('mwi-loot-unsaved-warn')).toBe(false);
        await run(115);
        expect(badge().classList.contains('mwi-loot-unsaved-warn')).toBe(true);
        expect(badge().title).not.toContain('be lost');
        for (let i = 16; i <= 25; i += 1) await run(100 + i);
        expect(badge().textContent).toBe('20+');
        expect(badge().title).toBe(
            'At least 20 runs since counting started. The game keeps only the last 20, so older ones may ' +
                'already be lost. Open this to save the rest.'
        );
        expect(game.store.get(KEY).starts).toHaveLength(21);
    });

    test('still counts when the write fails, and keeps those starts once it works', async () => {
        await start();
        game.failWrites = true;
        await run(101);
        await run(102);
        expect(badge().textContent).toBe('2');
        game.failWrites = false;
        await run(103);
        expect(badge().textContent).toBe('3');
        expect(game.store.get(KEY).starts).toHaveLength(3);
    });
});

describe('a record that cannot be read at login', () => {
    const stored = () => ({
        runId: '100',
        runAt: START - 5000,
        queue: ['100'],
        starts: Array.from({ length: 18 }, (_, i) => START - 20_000 + i),
        savedThrough: START - 30_000,
        opened: true,
    });

    test('loses nothing, and the queue is still compared once it can be', async () => {
        game.store.set(KEY, stored());
        game.failWrites = true;
        game.actions = [action(101, 1)];
        await start();
        await run(102);
        expect(game.store.get(KEY).starts).toHaveLength(18);
        game.failWrites = false;
        await run(103);
        expect(game.store.get(KEY).starts).toHaveLength(21);
        expect(game.store.get(KEY)).toMatchObject({ runId: '103', queue: ['103'] });
        expect(badge().textContent).toBe('20+');
    });

    /** Storage recovers, and another tab's write makes this one read again */
    const recover = async () => {
        game.failWrites = false;
        storageWrite({ storeName: 'settings', keys: [KEY], origin: 'remote' });
        await flush();
    };

    test('with nothing stored yet, a run seen meanwhile is kept', async () => {
        game.failWrites = true;
        await start();
        await run(101);
        await recover();
        expect(game.store.get(KEY).starts).toHaveLength(1);
        expect(badge().textContent).toBe('1');
    });

    test('with nothing stored yet, an opening seen meanwhile is kept', async () => {
        game.failWrites = true;
        await start();
        openLog([row(100, Date.now())]);
        await flush();
        await recover();
        expect(game.store.get(KEY)).toMatchObject({ opened: true, starts: [] });
        await run(101);
        expect(badge().textContent).toBe('1');
    });

    test('what waits does not grow with each retry', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        game.failWrites = true;
        await lootLogUnsaved.initialize();
        for (let i = 0; i < 5; i += 1) {
            await vi.advanceTimersByTimeAsync(60_000);
            await lootLogUnsaved.session.chain;
        }
        expect(game.updates).toBeGreaterThan(4);
        expect(lootLogUnsaved.session.pending).toHaveLength(1);
    });

    test('tries again by itself', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        game.store.set(KEY, stored());
        game.failWrites = true;
        await lootLogUnsaved.initialize();
        expect(badge()).toBeNull();
        game.failWrites = false;
        await vi.advanceTimersByTimeAsync(2000);
        await lootLogUnsaved.session.chain;
        expect(badge().textContent).toBe('18');
    });
});

describe('a requeued action', () => {
    test('that hands the front over with only a completed message is counted, both ways', async () => {
        await start();
        const tick = async (id, ordinal) => {
            game.actions = [action(100, id === 100 ? ordinal : 1), action(200, id === 200 ? ordinal : 2)];
            emit('action_completed', { endCharacterAction: action(id, ordinal) });
            await flush();
        };
        await tick(100, 3);
        expect(badge().textContent).toBe('1');
        await tick(200, 4);
        expect(badge().textContent).toBe('2');
    });
});

describe('runs that complete nothing', () => {
    const milk = (id, currentCount = 0, extra = {}) =>
        action(id, 1, { actionHrid: '/actions/milking/cow', currentCount, ...extra });
    const queue = async (...actions) => {
        vi.setSystemTime(Date.now() + 60_000);
        game.actions = actions;
        emit('actions_updated', {});
        await flush();
    };

    beforeEach(async () => {
        game.actions = [];
        await start();
    });

    test('start, cancel, start, cancel counts none, with one write per change', async () => {
        const before = game.updates;
        await queue(milk(101));
        expect(badge().textContent).toBe('1');
        await queue();
        await queue(milk(102));
        await queue();
        expect(badge()).toBeNull();
        expect(game.store.get(KEY).starts).toEqual([]);
        expect(game.updates).toBe(before + 4);
    });

    test('a switch from one empty run to another counts only the running one', async () => {
        await queue(milk(101));
        await queue(milk(102));
        await queue(milk(103));
        expect(badge().textContent).toBe('1');
    });

    test('a run with a completion stays after the switch', async () => {
        await queue(milk(101));
        emit('action_completed', { endCharacterAction: milk(101, 1, { isDone: true }) });
        await queue(milk(102));
        await queue();
        expect(badge().textContent).toBe('1');
    });

    test('a run whose queued copy shows a count stays', async () => {
        await queue(milk(101));
        await queue(milk(102, 0, { ordinal: 0 }), milk(101, 2));
        expect(badge().textContent).toBe('2');
    });

    test('a resumed run with no new completion is taken back: cancelling twice leaves the one running', async () => {
        await queue(milk(101, 4));
        openLog([row(101, Date.now())]);
        await flush();
        for (const other of [102, 103]) {
            await queue(milk(other, 0, { ordinal: 0 }), milk(101, 4));
            await queue(milk(101, 4));
        }
        expect(badge().textContent).toBe('1');
    });

    test('a resumed run with one completion stays', async () => {
        await queue(milk(101, 4));
        emit('action_completed', { endCharacterAction: milk(101, 5) });
        await queue();
        expect(badge().textContent).toBe('1');
    });

    test('a resumed run whose count could not be read stays', async () => {
        await queue(milk(101, null));
        await queue();
        expect(badge().textContent).toBe('1');
    });

    test('a run first seen through its own completion stays', async () => {
        await queue(milk(101, 4));
        emit('action_completed', { endCharacterAction: milk(101, 5) });
        game.actions = [milk(102, 1)];
        emit('action_completed', { endCharacterAction: milk(102, 1) });
        await flush();
        await queue();
        expect(badge().textContent).toBe('2');
    });

    /** A message reaching the socket; the data manager's events for it run later */
    const message = (type, data) => [...(game.socket.get(type) || [])].forEach((fn) => fn(data));
    const completed = (run) => ({ endCharacterAction: run });
    const updated = (...runs) => ({ endCharacterActions: runs });

    test('a queue edit, a first completion and the hand-over before any listener keep the run', async () => {
        await queue(milk(101));
        const done = milk(101, 1, { isDone: true });
        message('actions_updated', updated(milk(103)));
        message('action_completed', completed(done));
        message('actions_updated', updated(done));
        game.actions = [milk(102)];
        emit('actions_updated', {});
        emit('action_completed', completed(done));
        emit('actions_updated', {});
        await flush();
        expect(badge().textContent).toBe('2');
    });

    test('a finished run whose queue update lands before its completion is kept', async () => {
        await queue(milk(101));
        const done = milk(101, 1, { isDone: true });
        message('actions_updated', updated(done));
        await queue();
        message('action_completed', completed(done));
        emit('action_completed', completed(done));
        await flush();
        expect(badge().textContent).toBe('1');
    });

    test('a completion that empties the queue before its listener runs keeps the run', async () => {
        await queue(milk(101));
        const done = milk(101, 1, { isDone: true });
        message('action_completed', completed(done));
        await queue();
        expect(badge().textContent).toBe('1');
    });

    test('a cancel whose update shows the count unmoved is still taken back', async () => {
        await queue(milk(101));
        message('actions_updated', updated(milk(101, 0, { isDone: true })));
        await queue();
        expect(badge()).toBeNull();
    });

    test('empty runs on a full log do not cost a real start', async () => {
        for (let i = 1; i <= 25; i += 1) await queue(milk(100 + i, null));
        for (const id of [201, 202, 203]) await queue(milk(id));
        await queue();
        expect(badge().textContent).toBe('20+');
    });

    test.each(['/actions/combat/fly', '/actions/labyrinth/explore'])('a %s run with none seen stays', async (hrid) => {
        await queue(milk(101, 0, { actionHrid: hrid }));
        await queue();
        expect(badge().textContent).toBe('1');
    });

    test('a run stays after a reconnect or a reload', async () => {
        await queue(milk(101));
        emit('character_initialized', {});
        await queue();
        await queue(milk(102));
        lootLogUnsaved.disable();
        game.actions = [];
        await start();
        expect(badge().textContent).toBe('2');
    });

    test("another tab's start is left alone, and a taken-back one does not return from a stale copy", async () => {
        await queue(milk(101));
        const stale = structuredClone(game.store.get(KEY));
        const theirs = Date.now() + 1000;
        game.store.set(KEY, { ...stale, starts: [...stale.starts, theirs] });
        await queue();
        expect(game.store.get(KEY).starts).toEqual([theirs]);
        game.store.set(KEY, stale);
        storageWrite({ storeName: 'settings', keys: [KEY], origin: 'remote' });
        await flush();
        expect(game.store.get(KEY).starts).toEqual([theirs]);
    });

    test('a start another tab had already added is not removed', async () => {
        const at = Date.now() + 60_000;
        game.store.set(KEY, { ...game.store.get(KEY), runId: '101', runAt: at, queue: ['101'], starts: [at] });
        await queue(milk(101));
        await queue();
        expect(badge().textContent).toBe('1');
    });
});

describe('opening the log', () => {
    test('clears the count, counts the running run as saved, and the next hover says so', async () => {
        await start();
        await run(101);
        await run(102);
        openLog([row(101, Date.now() - 60_000), row(102, Date.now())]);
        await flush();
        expect(badge()).toBeNull();
        emit('actions_updated', {});
        await flush();
        expect(badge()).toBeNull();
        await run(101);
        expect(badge().textContent).toBe('1');
        expect(badge().title).toBe('At least 1 run since you last opened this.');
    });

    test('clears a full badge in the same millisecond', async () => {
        await start();
        for (let i = 1; i <= 22; i += 1) await run(100 + i);
        openLog([]);
        await flush();
        expect(badge()).toBeNull();
        expect(game.store.get(KEY).starts).toEqual([]);
    });

    test.each([
        ['storage is full, so the rows are not saved', () => (game.quota = true)],
        ['the message belongs to another connection', () => (game.fromInitialized = false)],
    ])('does not clear when %s', async (_name, arrange) => {
        await start();
        await run(101);
        arrange();
        openLog([row(101, Date.now())]);
        await flush();
        expect(badge().textContent).toBe('1');
    });
});

describe('reloads, characters, other tabs and devices', () => {
    test('a different action after a reload is at least one more run; the same one is not', async () => {
        await start();
        await run(101);
        lootLogUnsaved.disable();
        expect(badge()).toBeNull();

        await start();
        expect(badge().textContent).toBe('1');
        lootLogUnsaved.disable();

        game.actions = [action(140, 9)];
        vi.setSystemTime(Date.now() + 3_600_000);
        await start();
        expect(badge().textContent).toBe('2');
        expect(badge().title).toMatch(/^At least 2 runs/);
    });

    test.each([
        ['on its last action', [action(104, 5)]],
        ['idle', []],
    ])('a queue of five that ran with the page closed counts four when reopened %s', async (_name, after) => {
        game.actions = [1, 2, 3, 4, 5].map((ordinal) => action(99 + ordinal, ordinal));
        await start();
        lootLogUnsaved.disable();
        game.actions = after;
        vi.setSystemTime(Date.now() + 3_600_000);
        await start();
        expect(badge().textContent).toBe('4');
        expect(badge().title).toBe('About 4 runs since counting started.');
        game.listeners.get('character_initialized').forEach((fn) => fn({}));
        await flush();
        expect(badge().textContent).toBe('4');
    });

    test('rows stamped ahead of this clock do not later drop a run started after the opening', async () => {
        await start();
        const serverAhead = row(100, Date.now(), Date.now() + 30_000);
        openLog([serverAhead]);
        await flush();
        vi.setSystemTime(Date.now() - 55_000);
        await run(101);
        pull([serverAhead]);
        await flush();
        expect(badge().textContent).toBe('1');
    });

    test('a reconnect compares the queue again', async () => {
        await start();
        game.actions = [action(101, 1)];
        emit('character_initialized', {});
        await flush();
        expect(badge().textContent).toBe('1');
    });

    test('a switch during a save leaves each character its own count', async () => {
        await start();
        let release;
        game.gate = new Promise((resolve) => (release = resolve));
        vi.setSystemTime(Date.now() + 60_000);
        game.actions = [action(101, 1)];
        emit('actions_updated', {});
        const pending = lootLogUnsaved.session.chain;

        game.charId = 'c2';
        game.actions = [action(900, 1)];
        emit('actions_updated', {});
        lootLogUnsaved.disable();
        game.gate = null;
        const second = lootLogUnsaved.initialize();
        release();
        await pending;
        await second;
        await flush();

        expect(game.store.get(KEY)).toMatchObject({ runId: '101' });
        expect(game.store.get('toolasha_local_lootLogUnsaved_c2')).toMatchObject({ runId: '900', starts: [] });
        expect(badge()).toBeNull();
    });

    test('another tab opening the log clears this one', async () => {
        await start();
        await run(101);
        const stored = game.store.get(KEY);
        game.store.set(KEY, { ...stored, starts: [], savedThrough: Date.now() + 1, opened: true });
        storageWrite({ storeName: 'settings', keys: [KEY], origin: 'remote' });
        await flush();
        expect(badge()).toBeNull();
    });

    test('saved rows pulled from another device clear only the starts they had seen', async () => {
        await start();
        await run(101);
        await run(102);
        const openedElsewhere = Date.now() + 30_000;
        for (let i = 3; i <= 14; i += 1) await run(100 + i);
        expect(badge().textContent).toBe('14');

        // The history store has its own copy in memory, read before the pull
        await lootLogHistory.getHistoricalEntries(new Set());
        pull([row(102, openedElsewhere - 90_000, openedElsewhere)]);
        await flush();
        expect(badge().textContent).toBe('12');
        expect(badge().title).toBe('At least 12 runs since you last opened this.');
    });

    test('old history, or a pull for another character, clears nothing', async () => {
        game.store.set('lootLogRec_c1_2026-12-26T10', [row(1, START - 86_400_000)]);
        await start();
        await run(101);
        expect(badge().textContent).toBe('1');
        expect(badge().title).toContain('since counting started');

        pull([row(5, Date.now() + 1000)], 'lootLogRec_c2_2026-12-27T10');
        await flush();
        expect(badge().textContent).toBe('1');
    });

    test('a log opened while the count was off is found in the history on the next start', async () => {
        await start();
        await run(101);
        lootLogUnsaved.disable();
        game.store.set(HOUR_KEY, [row(101, Date.now() + 5000)]);
        vi.setSystemTime(Date.now() + 60_000);
        await start();
        expect(badge()).toBeNull();
    });
});

describe('the sidebar', () => {
    beforeEach(async () => {
        await start();
        await run(101);
    });

    test('puts the count back when the game redraws the row or drops the node', async () => {
        document.body.innerHTML = sidebar();
        await flush();
        expect(badges()).toHaveLength(1);

        badge().remove();
        await flush();
        expect(badges()).toHaveLength(1);
    });

    test('has a dot on the icon for a collapsed sidebar, gone with the number', async () => {
        const dot = () => document.querySelector('.mwi-loot-unsaved-dot');
        expect(dot().previousElementSibling.tagName.toLowerCase()).toBe('svg');
        expect(dot().parentElement.className).toContain('NavigationBar_nav__');
        expect(dot().classList.contains('mwi-loot-unsaved-warn')).toBe(false);
        for (let i = 2; i <= 15; i += 1) await run(100 + i);
        expect(document.querySelectorAll('.mwi-loot-unsaved-dot')).toHaveLength(1);
        expect(dot().classList.contains('mwi-loot-unsaved-warn')).toBe(true);

        // Which of the two shows is the stylesheet's: the game's own collapsed class, on a phone only
        const css = document.getElementById('mwi-loot-unsaved-style').textContent.replace(/\s+/g, ' ');
        expect(css).toContain('[class*="NavigationBar_collapsed"] .mwi-loot-unsaved { display: none; }');
        expect(css).toContain('[class*="NavigationBar_collapsed"] .mwi-loot-unsaved-dot { display: block; }');
        expect(css).toMatch(/\.mwi-loot-unsaved-dot \{ display: none;[^}]*pointer-events: none;/);
        // In the row it squeezed the icon from 17 px to 13
        expect(css).toMatch(/\.mwi-loot-unsaved-dot \{[^}]*position: absolute;/);

        openLog([]);
        await flush();
        expect(dot()).toBeNull();
        await run(200);
        lootLogUnsaved.disable();
        expect(dot()).toBeNull();
    });

    test('marks both the desktop and the phone bar', async () => {
        document.body.insertAdjacentHTML('beforeend', sidebar());
        await flush();
        expect(badges()).toHaveLength(2);
    });

    test('takes the count off a row the game reuses for another entry', async () => {
        const use = badge().closest('[class*="navigationLink__"]').querySelector('use');
        use.setAttribute('href', '/static/media/misc_sprite.svg#settings');
        await run(102);
        expect(badges()).toHaveLength(0);
    });
});

describe('settings', () => {
    test.each(['lootLogUnsavedCount', 'lootLogHistory'])('does nothing with %s off', async (key) => {
        game.settings[key] = false;
        await start();
        await run(101);
        expect(badge()).toBeNull();
        expect(game.updates).toBe(0);
        expect(game.listeners.size).toBe(0);
    });

    test('disable takes everything with it, and enabling again picks the count up', async () => {
        await start();
        await run(101);
        lootLogUnsaved.disable();
        expect(badge()).toBeNull();
        expect(document.getElementById('mwi-loot-unsaved-style')).toBeNull();
        expect([...game.listeners.values()].every((set) => set.size === 0)).toBe(true);
        expect([...game.socket.values()].every((set) => set.size === 0)).toBe(true);
        expect(game.writeListeners.size).toBe(0);
        document.body.innerHTML = sidebar();
        await flush();
        expect(badge()).toBeNull();

        await start();
        expect(badge().textContent).toBe('1');
    });
});

test('never asks the game for the loot log', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'loot-log-unsaved.js'), 'utf8');
    expect(source).not.toMatch(/get_loot_log|\.send\(|\.click\(/);
});

test('one run is singular', () => {
    expect(hoverText(1, true)).toBe('At least 1 run since you last opened this.');
});
