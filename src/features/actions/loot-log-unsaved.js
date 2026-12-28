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
 * number is a lower bound and the hover says "at least".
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

const KEY_PREFIX = 'toolasha_local_lootLogUnsaved_';
const HISTORY_STORE = 'lootLogHistory';
const BADGE_CLASS = 'mwi-loot-unsaved';
const STYLE_ID = 'mwi-loot-unsaved-style';
const LINK_SELECTOR = '[class*="NavigationBar_navigationLink__"]';
/** A saved row's `endTime` can trail the start we watched for it by the message's delay */
const EVIDENCE_TOLERANCE_MS = 2000;

const CSS = `
    .${BADGE_CLASS} {
        display: inline-block;
        margin-left: auto;
        padding: 0 6px;
        border-radius: 9px;
        background: #5a6178;
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        line-height: 18px;
        white-space: nowrap;
    }
    .${BADGE_CLASS}.mwi-loot-unsaved-warn {
        background: #d97d0d;
    }
`;

/**
 * @param {*} value - A stored record
 * @returns {Object|null} The record, or null when it is not one
 */
function readRecord(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.starts)) return null;
    return {
        runId: value.runId ?? null,
        runAt: Number(value.runAt) || 0,
        starts: value.starts.filter(Number.isFinite),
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
    return {
        runId: latest.runId,
        runAt: latest.runAt,
        starts: [...new Set([...stored.starts, ...held.starts])]
            .filter((t) => t > savedThrough)
            .sort((a, b) => a - b)
            .slice(-GAME_LOG_ROWS),
        savedThrough,
        opened: stored.opened || held.opened,
    };
}

/**
 * @param {string|null} id - The running action's id, null when idle
 * @param {number} at - Server time it was seen
 * @returns {(record: Object) => Object} Counts a start when the running action changed
 */
function noteRunning(id, at) {
    return (record) => {
        if (id === null || id === record.runId) return record;
        // Strictly later than everything already there, so a clock that stepped back cannot lose a start
        const t = Math.max(at, record.savedThrough + 1, (record.starts.at(-1) ?? 0) + 1);
        return { ...record, runId: id, runAt: at, starts: [...record.starts, t].slice(-GAME_LOG_ROWS) };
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
    };
}

/**
 * @param {number} count - Runs started since the log was last saved
 * @param {boolean} opened - Whether it has been opened while counting
 * @returns {string} The badge's hover text
 */
export function hoverText(count, opened) {
    const since = opened ? 'since you last opened this' : 'since counting started';
    const text = `At least ${count} ${count === 1 ? 'run' : 'runs'} ${since}.`;
    if (count < GAME_LOG_ROWS) return text;
    return (
        `${text} The game keeps only the last ${GAME_LOG_ROWS}, so older ones are already lost. ` +
        'Open this to save the rest.'
    );
}

/** @returns {string|null} The id of the action the game is running */
function runningId() {
    const action = runningAction(dataManager.getCurrentActions() || []);
    return action?.id != null ? String(action.id) : null;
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
        // Every second in a fight, so the running action's own tick ends at one comparison
        onData('action_completed', (data) => {
            const id = data?.endCharacterAction?.id;
            if (id != null && String(id) === session.seenId) return;
            this._noteRunningNow(session);
        });
        // A reconnect: the queue may have moved while the socket was away, and another tab may have written
        onData('character_initialized', () => {
            this._noteRunningNow(session, true);
            this._checkHistory(session);
        });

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
     * @param {boolean} [always] - Compare with the stored record even if this tab has seen this id
     * @private
     */
    _noteRunningNow(session, always = false) {
        if (!this._isCurrent(session)) return;
        const id = runningId();
        if (!always && (id === null || id === session.seenId)) return;
        if (id !== null) session.seenId = id;
        this._apply(session, noteRunning(id, serverNow()), id);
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

        const id = runningId();
        if (id !== null) session.seenId = id;
        const at = serverNow();
        this._apply(
            session,
            (record) => ({
                ...savedUpTo(Math.max(at, record.starts.at(-1) ?? 0), record),
                // The running row is in the log, so it is not counted again
                runId: id ?? record.runId,
                runAt: at,
            }),
            id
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
            this._apply(session, (record) => record, session.seenId);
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
            // Nothing to drop, so the stored history (up to 2,000 entries) is not read for it
            if (!this._isCurrent(session) || !session.record?.starts.length) return;
            const entries = await lootLogHistory.getHistoricalEntries(new Set());
            if (!this._isCurrent(session)) return;
            let newest = 0;
            for (const entry of entries) {
                newest = Math.max(newest, Date.parse(entry?.endTime) || 0, Date.parse(entry?.startTime) || 0);
            }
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
     * @param {string|null} id - The running action at the time, for a character with no record yet
     * @private
     */
    _apply(session, change, id) {
        const at = serverNow();
        this._queue(session, () => this._write(session, change, { runId: id, runAt: at }));
    },

    /**
     * One change in one transaction, so two tabs cannot count one start twice or lose an opening. A write that fails
     * still moves this tab's copy, which is merged back in next time.
     * @private
     */
    async _write(session, change, first = { runId: null, runAt: 0 }) {
        const fresh = { ...first, starts: [], savedThrough: first.runAt, opened: false };
        const next = (stored) => change(mergeRecords(readRecord(stored), session.record) ?? fresh);
        const result = await storage.update(
            session.key,
            (stored) => {
                const value = next(stored);
                return JSON.stringify(value) === JSON.stringify(stored) ? undefined : value;
            },
            'settings'
        );
        session.record = (result && readRecord(result.value)) || next(undefined);
        this._draw(session);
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
        for (const link of document.querySelectorAll(LINK_SELECTOR)) {
            const isLootLog = Boolean(getIconHref(link, '#loot_tracker'));
            let badge = link.querySelector(`.${BADGE_CLASS}`);
            if (!isLootLog || count === 0) badge?.remove();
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
            const title = hoverText(count, session.record.opened);
            if (badge.title !== title) badge.title = title;
            badge.classList.toggle('mwi-loot-unsaved-warn', count >= WARN_AT);
        }
    },

    disable() {
        const session = this.session;
        if (!session) return;
        this.session = null;
        session.unregister.forEach((fn) => fn());
        session.watched.forEach((unwatch) => unwatch());
        session.watched.clear();
        document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
        removeStyles(STYLE_ID);
    },
};

export default lootLogUnsaved;
