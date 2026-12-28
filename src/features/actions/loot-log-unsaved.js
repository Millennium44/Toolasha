/**
 * Loot Log unsaved run count
 *
 * The game sends the loot log only when its screen opens (or Refresh is pressed), and it holds only the last 20 runs,
 * the running one included. Whatever is pushed out before an opening is never saved. This counts the runs that have
 * started since the last opening and shows the number on the "Loot & XP Log" sidebar entry. It never asks the game for
 * the log: one player press is one game request.
 *
 * A run starts when the running action's id changes. An action interrupted and resumed keeps its id but starts a new
 * row, so starts are counted, not distinct ids. Runs that began while nothing was listening cannot be seen, so the
 * hover says "at least". The queued ids are kept too: one that left the queue while nothing was listening is counted,
 * since a queue that drained with the page closed would otherwise count as one run or none.
 *
 * A run that ends with no completed action leaves no row. So a skilling run this tab watched start or resume is
 * counted then, and taken back if it stops running with its count where it was and no completion seen. Combat,
 * dungeon and labyrinth completions were not measured, and an unwatched run's or an unreadable count is unknown:
 * those stay counted.
 *
 * The record keeps the start times rather than a number, because another device can prove an opening that happened
 * hours ago (its saved rows arrive by sync): only the starts that log had seen are dropped. It is device-local
 * (`toolasha_local_`): it is what this device watched, and synced history is what carries an opening between devices.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import domObserver from '../../core/dom-observer.js';
import { serverNow } from '../../core/server-clock.js';
import { runningAction } from '../../utils/combat-actions.js';
import { getIconHref } from '../../utils/game-lookups.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import lootLogHistory from './loot-log-history.js';

/** How many runs the game's loot log holds */
export const GAME_LOG_ROWS = 20;
/** From here the badge turns orange */
export const WARN_AT = 15;

/** One more than the game holds, so taking back the running start cannot bring a full log under 20 */
const MAX_STARTS = GAME_LOG_ROWS + 1;
/** Taken-back start times kept, so another copy of the record cannot bring one back */
const MAX_DROPPED = 40;
/** Action types whose completions were not measured: never taken back */
const KEEP_ALWAYS = ['/actions/combat/', '/actions/labyrinth/'];

const KEY_PREFIX = 'toolasha_local_lootLogUnsaved_';
const HISTORY_STORE = 'lootLogHistory';
const BADGE_CLASS = 'mwi-loot-unsaved';
const DOT_CLASS = 'mwi-loot-unsaved-dot';
const STYLE_ID = 'mwi-loot-unsaved-style';
const LINK_SELECTOR = '[class*="NavigationBar_navigationLink__"]';
/** A saved row's `endTime` can trail the start we watched for it by the message's delay */
const EVIDENCE_TOLERANCE_MS = 2000;
/** Waits before trying a change again when the record has never been read; the last one repeats */
const RETRY_DELAYS_MS = [2000, 10000, 60000];

const CSS = `
    .${BADGE_CLASS} {
        display: inline-block;
        flex-shrink: 0;
        box-sizing: border-box;
        min-width: 20px;
        height: 20px;
        margin-left: auto;
        padding: 0 4px;
        border-radius: 10px;
        background: #5a6178;
        color: #fff;
        font-size: 13px;
        font-weight: 600;
        line-height: 20px;
        text-align: center;
        white-space: nowrap;
    }
    @media only screen and (max-width: 48rem) {
        .${BADGE_CLASS} {
            min-width: 14px;
            height: 14px;
            padding: 0 3px;
            border-radius: 7px;
            font-size: 10px;
            line-height: 14px;
        }
    }
    .${DOT_CLASS} {
        display: none;
        /* Where the game puts its own dots, and out of the row so the icon keeps its size */
        position: absolute;
        top: 0.25rem;
        right: 0.25rem;
        width: 0.5rem;
        height: 0.5rem;
        border-radius: 50%;
        background: #5a6178;
        pointer-events: none;
    }
    .${BADGE_CLASS}.mwi-loot-unsaved-warn,
    .${DOT_CLASS}.mwi-loot-unsaved-warn {
        background: #d97d0d;
    }
    /* The game hides contentContainer, and our number in it, on a collapsed phone sidebar: a dot takes its place */
    @media only screen and (max-width: 48rem) {
        [class*="NavigationBar_collapsed"] .${BADGE_CLASS} {
            display: none;
        }
        [class*="NavigationBar_collapsed"] .${DOT_CLASS} {
            display: block;
        }
    }
`;

/** A change that changes nothing: rereads the record and writes what this tab holds */
const reread = (record) => record;

/**
 * @param {*} value - A stored record
 * @returns {Object|null} The record, or null when it is not one
 */
function readRecord(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.starts)) return null;
    return {
        runId: value.runId ?? null,
        runAt: Number(value.runAt) || 0,
        queue: Array.isArray(value.queue) ? value.queue.map(String) : [],
        starts: value.starts.filter(Number.isFinite),
        guessed: Array.isArray(value.guessed) ? value.guessed.filter(Number.isFinite) : [],
        dropped: Array.isArray(value.dropped) ? value.dropped.filter(Number.isFinite) : [],
        savedThrough: Number(value.savedThrough) || 0,
        opened: Boolean(value.opened),
    };
}

/**
 * Two copies of one character's record (the stored one and this tab's): every start either saw that neither has
 * since proven saved.
 * @param {Object|null} stored - What storage holds
 * @param {Object|null} held - What this tab holds
 * @returns {Object|null}
 */
function mergeRecords(stored, held) {
    if (!stored || !held) return stored || held;
    const savedThrough = Math.max(stored.savedThrough, held.savedThrough);
    const latest = held.runAt > stored.runAt ? held : stored;
    const dropped = [...new Set([...stored.dropped, ...held.dropped])]
        .filter((t) => t > savedThrough)
        .sort((a, b) => a - b)
        .slice(-MAX_DROPPED);
    const starts = [...new Set([...stored.starts, ...held.starts])]
        .filter((t) => t > savedThrough && !dropped.includes(t))
        .sort((a, b) => a - b)
        .slice(-MAX_STARTS);
    return {
        runId: latest.runId,
        runAt: latest.runAt,
        queue: latest.queue,
        starts,
        guessed: [...new Set([...stored.guessed, ...held.guessed])].filter((t) => starts.includes(t)),
        dropped,
        savedThrough,
        opened: stored.opened || held.opened,
    };
}

/**
 * @param {{id: string|null, queue: string[]}} now - The running action (null when idle) and every queued id
 * @param {number} at - Server time they were seen
 * @param {boolean} unwatched - Nothing was listening since the record was written, so an id that has left the queue
 *   counts as a run (it ran, or was removed elsewhere: too high is the mild side)
 * @returns {(record: Object) => Object} Counts the starts
 */
function noteQueue({ id, queue }, at, unwatched) {
    return (record) => {
        const switched = id !== null && id !== record.runId;
        // The one that was running was counted when it started
        const gone = unwatched ? record.queue.filter((q) => q !== record.runId && !queue.includes(q)).length : 0;
        if (!switched && queue.join() === record.queue.join()) return record;

        const starts = [...record.starts];
        const guessed = [...record.guessed];
        for (let i = 0; i < gone + (switched ? 1 : 0); i += 1) {
            // Strictly later than everything already there, so a clock that stepped back cannot lose a start
            const after = Math.max(record.savedThrough, starts.at(-1) ?? 0, record.dropped.at(-1) ?? 0);
            starts.push(Math.max(at, after + 1));
            // Only that the id left the queue, not that anyone saw it run: the hover says "about"
            if (i < gone) guessed.push(starts.at(-1));
        }
        return { ...record, runId: switched ? id : record.runId, runAt: at, queue, starts, guessed };
    };
}

/**
 * Applied after any take-back: cutting first would drop a real start to make room for one about to be removed.
 * @param {Object} record - The record
 * @returns {Object} The record with no more starts than are kept
 */
function cap(record) {
    if (record.starts.length <= MAX_STARTS) return record;
    const starts = record.starts.slice(-MAX_STARTS);
    return { ...record, starts, guessed: record.guessed.filter((t) => starts.includes(t)) };
}

/**
 * @param {Object} record - The record, with the switch away already noted
 * @param {{t: number|null}|null} ended - A run that stopped with no completed action; `t` is the start this tab
 *   added for it, null when it added none (another tab's start is never removed)
 * @param {string|null} runningNow - The running action
 * @returns {Object}
 */
function takeBack(record, ended, runningNow) {
    if (ended?.t == null || !record.starts.includes(ended.t)) return record;
    return {
        ...record,
        // Idle: should the same id run again, it is a new start
        runId: runningNow,
        starts: record.starts.filter((t) => t !== ended.t),
        guessed: record.guessed.filter((t) => t !== ended.t),
        dropped: [...record.dropped, ended.t].sort((a, b) => a - b).slice(-MAX_DROPPED),
    };
}

/**
 * @param {number} through - Every run started by this time is saved
 * @param {Object} record - The record
 * @returns {Object}
 */
function savedUpTo(through, record) {
    return {
        ...record,
        savedThrough: Math.max(record.savedThrough, through),
        opened: true,
        starts: record.starts.filter((t) => t > through),
        guessed: record.guessed.filter((t) => t > through),
    };
}

/**
 * @param {number} count - Runs started since the log was last saved
 * @param {boolean} opened - Whether it has been opened while counting
 * @param {boolean} [estimated] - Whether any of them is inferred from an id having left the queue
 * @returns {string} The badge's hover text
 */
export function hoverText(count, opened, estimated = false) {
    const since = opened ? 'since you last opened this' : 'since counting started';
    const text = `${estimated ? 'About' : 'At least'} ${count} ${count === 1 ? 'run' : 'runs'} ${since}.`;
    if (count < GAME_LOG_ROWS) return text;
    return (
        `${text} The game keeps only the last ${GAME_LOG_ROWS}, so older ones may already be lost. ` +
        'Open this to save the rest.'
    );
}

/** @returns {{id: string|null, queue: string[]}} The id the game is running, and every unfinished queued id */
function readQueue() {
    const actions = dataManager.getCurrentActions() || [];
    const running = runningAction(actions);
    return {
        id: running?.id != null ? String(running.id) : null,
        queue: actions
            .filter((a) => a && !a.isDone && a.id != null)
            .map((a) => String(a.id))
            .sort(),
    };
}

/**
 * @param {Array<Object>} entries - Loot log rows
 * @returns {number} The latest time any of them carries, 0 for none
 */
function newestStamp(entries) {
    let newest = 0;
    for (const entry of entries) {
        newest = Math.max(newest, Date.parse(entry?.endTime) || 0, Date.parse(entry?.startTime) || 0);
    }
    return newest;
}

const lootLogUnsaved = {
    /** Everything belonging to one character's run of the module; null while it is off */
    session: null,

    /**
     * @returns {Promise<void>} Settles once the stored record has been read and compared
     */
    async initialize() {
        if (this.session) return;
        if (!config.getSetting('lootLogUnsavedCount') || !config.getSetting('lootLogHistory')) return;
        const charId = dataManager.getCurrentCharacterId();
        if (!charId) return;

        const session = {
            charId,
            key: `${KEY_PREFIX}${charId}`,
            record: null,
            seenId: null,
            seenQueue: '',
            seenOrdinal: undefined,
            tentative: null,
            pending: [],
            retry: null,
            failures: 0,
            chain: Promise.resolve(),
            checkQueued: false,
            unregister: [],
            watched: new Map(),
        };
        this.session = session;
        addStyles(CSS, STYLE_ID);

        this._listen(session);
        // The queue as it stands: a different action than the one last seen is a run that started unwatched
        this._noteRunningNow(session, true);
        this._checkHistory(session);
        this._draw(session);
        await session.chain;
    },

    /** @private */
    _listen(session) {
        const onData = (event, handler) => {
            dataManager.on(event, handler);
            session.unregister.push(() => dataManager.off(event, handler));
        };
        onData('actions_updated', () => this._noteRunningNow(session));
        // Every second in a fight, so the running action's own tick ends at two comparisons. A moved ordinal means
        // it was requeued, which can hand the front to another action with no other message
        onData('action_completed', (data) => {
            const action = data?.endCharacterAction;
            // It completed something, so it has a row
            if (session.tentative && String(action?.id) === session.tentative.id) session.tentative = null;
            if (action?.id != null && String(action.id) === session.seenId && action.ordinal === session.seenOrdinal) {
                return;
            }
            session.seenOrdinal = action?.ordinal;
            this._noteRunningNow(session, false, String(action?.id));
        });
        // A reconnect: the queue may have moved while the socket was away, and another tab may have written
        onData('character_initialized', () => {
            // What completed while the socket was away is unknown, so the running start stays counted
            session.tentative = null;
            this._noteRunningNow(session, true);
            this._checkHistory(session);
        });

        // The events above run deferred, on a queue a finished run may already have left. These run as each message
        // lands, so a run seen to complete something is never taken back. Comparisons only
        const onCompleted = (data) => {
            if (session.tentative && String(data?.endCharacterAction?.id) === session.tentative.id) {
                session.tentative = null;
            }
        };
        const onQueue = (data) => {
            for (const action of data?.endCharacterActions || []) {
                const run = session.tentative;
                if (run && String(action?.id) === run.id && action.currentCount !== run.count) session.tentative = null;
            }
        };
        for (const [type, handler] of [
            ['action_completed', onCompleted],
            ['actions_updated', onQueue],
        ]) {
            webSocketHook.on(type, handler);
            session.unregister.push(() => webSocketHook.off(type, handler));
        }

        const onLootLog = (data, context) => this._onLootLog(session, data, context);
        webSocketHook.on('loot_log_updated', onLootLog);
        session.unregister.push(() => webSocketHook.off('loot_log_updated', onLootLog));

        session.unregister.push(storage.onWrite((write) => this._onWrite(session, write)));
        session.unregister.push(
            domObserver.onClass(
                'LootLogUnsaved',
                ['NavigationBar_navigationLink', 'NavigationBar_contentContainer', 'NavigationBar_textContainer'],
                () => this._draw(session)
            )
        );
    },

    /**
     * @param {Object} session - The session
     * @returns {boolean} Whether it is still the live one, for the character on screen
     * @private
     */
    _isCurrent(session) {
        return this.session === session && dataManager.getCurrentCharacterId() === session.charId;
    },

    /**
     * @param {Object} session - The session
     * @param {boolean} [unwatched] - At start-up and on a reconnect: compare with the stored record whatever this
     *   tab has seen, and count what left the queue
     * @param {string} [completedId] - The action whose completion brought us here
     * @private
     */
    _noteRunningNow(session, unwatched = false, completedId = undefined) {
        if (!this._isCurrent(session)) return;
        const now = readQueue();
        const seen = (now.id === null || now.id === session.seenId) && now.queue.join() === session.seenQueue;
        if (!unwatched && seen) return;
        this._remember(session, now);

        const actions = dataManager.getCurrentActions() || [];
        const find = (id) => actions.find((a) => a && String(a.id) === id);
        let ended = null;
        if (session.tentative && session.tentative.id !== now.id) {
            // One still queued says itself whether it completed anything
            const queued = find(session.tentative.id);
            if (!queued || queued.currentCount === session.tentative.count) ended = session.tentative;
            session.tentative = null;
        }
        const running = !unwatched && now.id !== null ? find(now.id) : null;
        // Seen first through its own completion, it has a row already: its count includes that one
        const watched =
            Number.isFinite(running?.currentCount) &&
            now.id !== completedId &&
            !KEEP_ALWAYS.some((prefix) => String(running.actionHrid).startsWith(prefix));
        const started =
            watched && session.tentative?.id !== now.id ? { id: now.id, count: running.currentCount, t: null } : null;
        if (started) session.tentative = started;

        const note = noteQueue(now, serverNow(), unwatched);
        this._apply(
            session,
            (record) => {
                const next = note(record);
                if (started && record.runId !== started.id && next.runId === started.id) {
                    started.t = next.starts.at(-1);
                }
                return cap(takeBack(next, ended, now.id));
            },
            now
        );
    },

    /** @private */
    _remember(session, { id, queue }) {
        if (id !== null) session.seenId = id;
        session.seenQueue = queue.join();
    },

    /**
     * The player opened the Loot Log or pressed Refresh: what the game sent is being saved.
     * @private
     */
    _onLootLog(session, data, context) {
        if (!Array.isArray(data?.lootLog)) return;
        if (!this._isCurrent(session) || !dataManager.isFromInitializedCharacter(context)) return;
        // Nothing is saved while storage is full (`loot-log-history.js`), so nothing is cleared
        if (storage.isQuotaExceeded()) return;

        const now = readQueue();
        this._remember(session, now);
        // The running row is in what was sent, completed or not
        session.tentative = null;
        const at = serverNow();
        // The rows' own stamps too: the game's clock can be ahead of this one, and these rows must not read later
        // as somebody else's opening
        const through = Math.max(at, newestStamp(data.lootLog));
        this._apply(
            session,
            (record) => ({
                ...savedUpTo(Math.max(through, record.starts.at(-1) ?? 0), record),
                // The running row is in the log, so it is not counted again
                runId: now.id ?? record.runId,
                runAt: at,
                queue: now.queue,
            }),
            now
        );
    },

    /** @private */
    _onWrite(session, { storeName, keys, origin }) {
        if (origin === 'local' || this.session !== session) return;
        // Another tab of this character opened the log, or counted
        if (
            (storeName === null || storeName === 'settings') &&
            origin !== 'commit' &&
            (!keys || keys.includes(session.key))
        ) {
            this._apply(session, reread, readQueue());
        }
        // Rows written by a sync pull: another device opened the log
        const prefix = `lootLogRec_${session.charId}_`;
        if (
            (storeName === null || storeName === HISTORY_STORE) &&
            (!keys || keys.some((key) => String(key).startsWith(prefix)))
        ) {
            this._checkHistory(session);
        }
    },

    /**
     * Drop the starts a saved row proves were seen by an opening.
     * @private
     */
    _checkHistory(session) {
        if (session.checkQueued) return;
        session.checkQueued = true;
        this._queue(session, async () => {
            session.checkQueued = false;
            // Nothing to drop, so the stored history is not read for it
            if (!this._isCurrent(session) || !session.record?.starts.length) return;
            const entries = await lootLogHistory.newestStoredEntries(session.charId);
            if (!this._isCurrent(session)) return;
            const newest = newestStamp(entries);
            if (!(newest > session.record.savedThrough)) return;
            await this._write(session, (record) =>
                newest > record.savedThrough ? savedUpTo(newest + EVIDENCE_TOLERANCE_MS, record) : record
            );
        });
    },

    /** @private */
    _queue(session, task) {
        session.chain = session.chain.then(task).catch((error) => {
            console.error('[LootLogUnsaved] Updating the count failed:', error);
        });
    },

    /**
     * @param {Object} session - The session
     * @param {(record: Object) => Object} change - The next record
     * @param {{id: string|null, queue: string[]}} now - The queue at the time, for a character with no record yet
     * @private
     */
    _apply(session, change, { id, queue }) {
        const at = serverNow();
        this._queue(session, () => this._write(session, change, { runId: id, runAt: at, queue }));
    },

    /**
     * One change in one transaction, so two tabs cannot count one start twice or lose an opening. A write that fails
     * still moves this tab's copy, which is merged back in next time. Until the record has been read there is no
     * copy to move: the change waits and is applied to the stored record, never to an empty one in its place.
     * @private
     */
    async _write(session, change, first = { runId: null, runAt: 0, queue: [] }) {
        const fresh = { ...first, starts: [], guessed: [], dropped: [], savedThrough: first.runAt, opened: false };
        const batch = [...session.pending, { change, fresh }];
        const next = (stored) =>
            batch.reduce(
                (record, waiting) => waiting.change(record),
                mergeRecords(readRecord(stored), session.record) ?? batch[0].fresh
            );
        const result = await storage.update(
            session.key,
            (stored) => {
                const value = next(stored);
                return JSON.stringify(value) === JSON.stringify(stored) ? undefined : value;
            },
            'settings'
        );
        if (result) {
            const waited = session.pending.length > 0;
            session.record = readRecord(result.value) || next(undefined);
            session.pending = [];
            session.failures = 0;
            clearTimeout(session.retry);
            session.retry = null;
            if (waited) this._checkHistory(session);
        } else if (session.record) {
            session.record = next(undefined);
        } else {
            // A reread adds nothing to what already waits, so the list does not grow while storage stays down
            if (change !== reread || !session.pending.length) session.pending = batch;
            this._retryLater(session);
        }
        this._draw(session);
    },

    /** @private */
    _retryLater(session) {
        if (session.retry || this.session !== session) return;
        const delay = RETRY_DELAYS_MS[Math.min(session.failures, RETRY_DELAYS_MS.length - 1)];
        session.failures += 1;
        session.retry = setTimeout(() => {
            session.retry = null;
            if (this._isCurrent(session)) this._apply(session, reread, readQueue());
        }, delay);
    },

    /**
     * Put the count on the sidebar entry, or take it off. Changes nothing that is already right, since it runs
     * from the observers its own changes wake.
     * @private
     */
    _draw(session) {
        if (!this._isCurrent(session)) return;
        for (const [link, unwatch] of session.watched) {
            if (link.isConnected) continue;
            unwatch();
            session.watched.delete(link);
        }

        const count = session.record?.starts.length ?? 0;
        const estimated = Boolean(session.record?.guessed.length);
        for (const link of document.querySelectorAll(LINK_SELECTOR)) {
            const isLootLog = Boolean(getIconHref(link, '#loot_tracker'));
            let badge = link.querySelector(`.${BADGE_CLASS}`);
            let dot = link.querySelector(`.${DOT_CLASS}`);
            if (!isLootLog || count === 0) {
                badge?.remove();
                dot?.remove();
            }
            if (!isLootLog) continue;
            // React can drop our node while keeping the row, which adds nothing for the observer above to see
            if (!session.watched.has(link)) {
                session.watched.set(
                    link,
                    createMutationWatcher(link, () => this._draw(session), undefined, 'LootLogUnsaved')
                );
            }
            if (count === 0) continue;

            if (!badge) {
                badge = document.createElement('div');
                badge.className = BADGE_CLASS;
                const host =
                    link.querySelector('[class*="NavigationBar_textContainer"]') ||
                    link.querySelector('[class*="NavigationBar_contentContainer"]') ||
                    link;
                host.appendChild(badge);
            }
            const text = count >= GAME_LOG_ROWS ? `${GAME_LOG_ROWS}+` : String(count);
            if (badge.textContent !== text) badge.textContent = text;
            const title = hoverText(Math.min(count, GAME_LOG_ROWS), session.record.opened, estimated);
            if (badge.title !== title) badge.title = title;
            badge.classList.toggle('mwi-loot-unsaved-warn', count >= WARN_AT);

            // Right after the icon, so it sits on the icon's top corner whatever the row's layout
            const icon = link.querySelector('svg');
            if (!dot && icon) {
                dot = document.createElement('div');
                dot.className = DOT_CLASS;
                icon.after(dot);
            }
            dot?.classList.toggle('mwi-loot-unsaved-warn', count >= WARN_AT);
        }
    },

    disable() {
        const session = this.session;
        if (!session) return;
        this.session = null;
        clearTimeout(session.retry);
        session.unregister.forEach((fn) => fn());
        session.watched.forEach((unwatch) => unwatch());
        session.watched.clear();
        document.querySelectorAll(`.${BADGE_CLASS}, .${DOT_CLASS}`).forEach((el) => el.remove());
        removeStyles(STYLE_ID);
    },
};

export default lootLogUnsaved;
