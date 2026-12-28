/**
 * Queue Monitor UI
 * Floating widget showing estimated queue time remaining for other characters.
 * Countdown ticks every 30 seconds. Color-coded: green > 1hr, yellow < 30min, red = 0.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { formatRelativeTime, timeReadable } from '../../utils/formatters.js';
import { applyTouchTarget } from '../../utils/touch-target.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeResizable } from '../../utils/floating-panel.js';
import { saveGeometry, restoreGeometry, clearSize } from '../../utils/panel-geometry.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { readHiddenCharacters, hideCharacter, showAllCharacters, isHiddenNow } from '../../utils/hidden-characters.js';
import queueSnapshot from './queue-snapshot.js';
import { longestLeftText, offlineCapEnd, queueTimeLeft, rowEndBounds } from './queue-projection.js';
import { offlineCapTrusted } from './queue-cap-trust.js';
import { GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';

const PANEL_ID = 'toolasha-queue-monitor';
const UPDATE_INTERVAL = 30_000; // 30 seconds
const STALE_THRESHOLD = 24 * 60 * 60 * 1000; // 24 hours

class QueueMonitorUI {
    constructor() {
        this.panel = null;
        this.bodyEl = null;
        this.timers = createTimerRegistry();
        this.collapsed = false;
        this.isDragging = false;
        this.dragOffset = { x: 0, y: 0 };
        this._expandedChars = new Set();
        this._confirmHideId = null;
        /** characterId → when it was hidden, as last read from the shared record (empty when the read fails) */
        this._hidden = {};
        this._initialized = false;
    }

    /**
     * Initialize the UI
     *
     * Two separate guards, because the leak has two shapes.
     *
     * `character_initialized` fires on a plain WebSocket reconnect to the same
     * character, not only on a character switch, and the entrypoint's own
     * "first load" path re-runs `featureRegistry.initializeFeatures()` whenever
     * that event's `_isCharacterSwitch` flag is false — which it is on a
     * reconnect. Unguarded, a reconnect would register a second `setInterval`
     * redraw loop and a second `character_initialized` listener every time it
     * happened; only the most recently stored one could ever be torn down
     * again, so every earlier one leaked for the rest of the session.
     *
     * The `_initialized` flag closes only the *same-tick* case: a second call
     * arriving before the first has suspended. It cannot close a teardown that
     * lands inside the collapse-state read below, because `disable()` clears
     * the flag — the suspended call then resumes past a guard that is no
     * longer set and registers its interval and listener anyway, on top of
     * whatever the fresh call registered. That is what the ownership ticket is
     * for: it survives the flag being cleared and reset.
     */
    async initialize() {
        if (this._initialized) return;
        this._initialized = true;

        // Load collapse state
        const ticket = captureOwner(this);
        this.collapsed = await storage.get('queueMonitor_collapsed', 'settings', false);
        if (!stillOurs(ticket)) return;

        this._buildPanel();
        this._updateDisplay();
        void this._reloadHidden();

        // Refresh display periodically
        this.timers.registerInterval(
            setInterval(async () => {
                // Other tabs write their own character's entry as they play; pick those up first
                await queueSnapshot.refresh();
                this._hidden = await readHiddenCharacters();
                this._updateDisplay();
            }, UPDATE_INTERVAL)
        );

        // Also refresh when switching characters (new snapshot available after re-init)
        this._boundOnInit = () => {
            // Delay slightly to allow snapshot to be saved
            setTimeout(() => this._updateDisplay(), 500);
        };
        dataManager.on('character_initialized', this._boundOnInit);
    }

    /**
     * Show the panel if it is hidden, hide it if it is up.
     *
     * The panel has no button of its own — it appears with the feature and
     * stays — so this is the only way to put it away without switching the
     * whole feature off in Settings.
     * @returns {boolean} Whether there was a panel to toggle
     */
    toggle() {
        if (!this.panel) return false;
        const hidden = this.panel.style.display === 'none';
        this.panel.style.display = hidden ? '' : 'none';
        if (hidden) bringPanelToFront(this.panel);
        return true;
    }

    /**
     * Disable and clean up
     */
    disable() {
        // First of all, so an `initialize()` parked on the collapse-state read
        // cannot resume into the interval and listener this is tearing down.
        noteTeardown(this);
        this.timers.clearAll();
        if (this._boundOnInit) {
            dataManager.off('character_initialized', this._boundOnInit);
            this._boundOnInit = null;
        }
        // A drag in progress holds document-level pointermove/pointerup
        // listeners that only remove themselves on pointerup — closing the
        // panel mid-drag (e.g. the queueMonitor setting is switched off while
        // the user is dragging it) would otherwise leak them for the rest of
        // the page's life, each one then throwing against the panel this is
        // about to null out.
        this._endDrag();
        this.detachResize?.();
        this.detachResize = null;
        this.resetSizeBtn = null;
        this._pinned = null;
        if (this.panel) {
            unregisterFloatingPanel(this.panel);
            this.panel.remove();
            this.panel = null;
        }
        this._initialized = false;
    }

    /**
     * Build the floating panel
     */
    _buildPanel() {
        if (this.panel) return;

        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        this.panel.style.cssText = `
            position: fixed;
            bottom: 20px;
            right: 20px;
            z-index: ${config.Z_FLOATING_PANEL};
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            min-width: 220px;
            max-width: 320px;
            font-family: 'Segoe UI', sans-serif;
            color: ${GAME_COLORS.text};
            font-size: 12px;
            box-shadow: ${GAME_FRAME.boxShadow};
            display: flex;
            flex-direction: column;
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 6px 10px;
            cursor: grab;
            border-bottom: 1px solid ${GAME_COLORS.border};
            user-select: none;
        `;
        header.innerHTML = `
            <span style="font-weight:600; font-size:12px; color:${GAME_COLORS.text};">Queue Monitor</span>
            <span id="toolasha-qm-status" style="display:none; flex:1 1 0; min-width:0; margin:0 8px; overflow:hidden;
                text-overflow:ellipsis; white-space:nowrap; font-size:12px; color:#9aa3b8;"></span>
            <span style="display:flex; align-items:center; gap:8px;">
                <button id="toolasha-qm-toggle" style="
                    background:none; border:none; color:#aaa; font-size:16px;
                    cursor:pointer; padding:0; line-height:1;">${this.collapsed ? '+' : '−'}</button>
                <button id="toolasha-qm-close" title="Close the Queue Monitor (turn it back on in Settings)" style="
                    background:none; border:none; color:#aaa; font-size:14px;
                    cursor:pointer; padding:0; line-height:1;">✕</button>
            </span>
        `;
        applyTouchTarget(header.querySelector('#toolasha-qm-toggle'), header.querySelector('#toolasha-qm-close'));
        this._setupDrag(header);

        // Body
        this.bodyEl = document.createElement('div');
        this.bodyEl.style.cssText = `
            padding: 8px 10px;
            display: ${this.collapsed ? 'none' : 'block'};
            max-height: 300px;
            overflow-y: auto;
        `;

        // Back to automatic sizing: a resize pins width and height, and this is the
        // way out. Hidden until there is a pinned size to leave.
        this.resetSizeBtn = document.createElement('button');
        this.resetSizeBtn.id = 'toolasha-qm-reset-size';
        this.resetSizeBtn.textContent = '↺';
        this.resetSizeBtn.title = 'Reset to automatic size';
        this.resetSizeBtn.style.cssText =
            'background:none; border:none; color:#aaa; font-size:14px; cursor:pointer; padding:0 6px; ' +
            'line-height:1; display:none;';
        this.resetSizeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._resetSize();
        });
        const toggleBtn = header.querySelector('#toolasha-qm-toggle');
        toggleBtn.parentElement.insertBefore(this.resetSizeBtn, toggleBtn);

        this.panel.appendChild(header);
        this.panel.appendChild(this.bodyEl);
        document.body.appendChild(this.panel);

        // The grip sits on the panel, outside the scrolling body, so the redraws
        // that rewrite bodyEl never touch it. The 220-320px width and 300px body
        // height are the automatic size; a pinned size lifts those caps.
        this.detachResize = makeResizable(this.panel, {
            minWidth: 180,
            minHeight: 90,
            // Before the grip measures the panel. The 220-320px width caps would stop the first drag at their own
            // values, and the panel is anchored bottom/right, where a grip on its bottom-right corner only follows
            // the pointer if the panel grows right and down: anchor it from the top left first. Size does not
            // depend on the anchor, and nothing here is saved.
            onStart: (panelEl) => {
                panelEl.style.minWidth = '0';
                panelEl.style.maxWidth = 'none';
                const rect = panelEl.getBoundingClientRect();
                panelEl.style.left = `${rect.left}px`;
                panelEl.style.top = `${rect.top}px`;
                panelEl.style.right = 'auto';
                panelEl.style.bottom = 'auto';
            },
            onResize: (size) => {
                if (this.collapsed) return;
                this._pinned = { width: `${size.width}px`, height: `${size.height}px` };
                this._applyPinned();
                saveGeometry(PANEL_ID, size);
            },
            onReset: () => this._resetSize(),
        });
        // Starting collapsed with no saved size: the grip must not be there to drag a collapsed panel tall
        this._applyPinned();
        const panel = this.panel;
        restoreGeometry(panel, PANEL_ID, { width: 180, height: 90 }, { position: false }).then(() => {
            if (this.panel !== panel || !panel.style.width) return;
            this._pinned = { width: panel.style.width, height: panel.style.height };
            this._applyPinned();
        });

        registerFloatingPanel(this.panel);

        // Bring to front on click
        this.panel.addEventListener('mousedown', () => bringPanelToFront(this.panel));

        // Toggle collapse
        header.querySelector('#toolasha-qm-toggle').addEventListener('click', (e) => {
            e.stopPropagation();
            this.collapsed = !this.collapsed;
            this.bodyEl.style.display = this.collapsed ? 'none' : 'block';
            e.target.textContent = this.collapsed ? '+' : '−';
            this._applyPinned();
            this._syncStatusLine();
            storage.set('queueMonitor_collapsed', this.collapsed, 'settings');
        });

        // Close for good: switch the panel's setting off. Its listener in queue-monitor.js takes the panel
        // and its Ctrl+K entry down; the queue snapshot and idle alerts keep running, as with Settings.
        header.querySelector('#toolasha-qm-close').addEventListener('click', (e) => {
            e.stopPropagation();
            config.setSetting('queueMonitor', false);
        });
    }

    /**
     * Put the panel's inline size in line with its pinned size and collapse state.
     *
     * A pinned height must not hold a collapsed panel open, so collapsed means
     * automatic height (and no grip); expanded means the pinned height again.
     */
    _applyPinned() {
        const panel = this.panel;
        if (!panel) return;
        const grip = panel.querySelector('.toolasha-resize-grip');
        if (grip) grip.style.display = this.collapsed ? 'none' : '';
        if (!this._pinned) {
            if (this.resetSizeBtn) this.resetSizeBtn.style.display = 'none';
            return;
        }
        panel.style.maxWidth = 'none';
        panel.style.width = this._pinned.width;
        panel.style.height = this.collapsed ? 'auto' : this._pinned.height;
        panel.style.overflow = 'hidden';
        this.bodyEl.style.maxHeight = 'none';
        this.bodyEl.style.flex = '1 1 auto';
        this.bodyEl.style.minHeight = '0';
        if (this.resetSizeBtn) this.resetSizeBtn.style.display = '';
    }

    /** Leave the pinned size: automatic width and height again, and forget the saved one. */
    _resetSize() {
        const panel = this.panel;
        if (!panel) return;
        this._pinned = null;
        for (const prop of ['width', 'height', 'overflow']) panel.style[prop] = '';
        // Back to the opening width caps that the first drag lifted
        panel.style.minWidth = '220px';
        panel.style.maxWidth = '320px';
        this.bodyEl.style.maxHeight = '300px';
        this.bodyEl.style.flex = '';
        this.bodyEl.style.minHeight = '';
        this._applyPinned();
        clearSize(PANEL_ID);
    }

    /**
     * Setup dragging on header
     * @param {HTMLElement} header
     */
    _setupDrag(header) {
        // Pointer events so a finger works too; mousedown never fires on a
        // touchscreen, and touch-action:none stops the browser claiming the
        // gesture for scrolling
        header.style.touchAction = 'none';
        this._dragHeader = header;

        // Stored on the instance, rather than kept as closures private to this
        // method, so `disable()` can remove them from `document` if it runs
        // mid-drag instead of only ever being able to remove them from a
        // `pointerup` that already fired.
        this._onPointerMove = (e) => {
            if (!this.isDragging || !this.panel) return;
            const x = e.clientX - this.dragOffset.x;
            const y = e.clientY - this.dragOffset.y;
            this.panel.style.left = `${x}px`;
            this.panel.style.top = `${y}px`;
            this.panel.style.right = 'auto';
            this.panel.style.bottom = 'auto';
        };

        this._onPointerUp = () => {
            this._endDrag();
        };

        this._onPointerDown = (e) => {
            if (e.target.tagName === 'BUTTON') return;
            this.isDragging = true;
            this.dragOffset.x = e.clientX - this.panel.getBoundingClientRect().left;
            this.dragOffset.y = e.clientY - this.panel.getBoundingClientRect().top;
            header.style.cursor = 'grabbing';
            e.preventDefault();

            // Attach document listeners only for the duration of the drag
            document.addEventListener('pointermove', this._onPointerMove);
            document.addEventListener('pointerup', this._onPointerUp);
            document.addEventListener('pointercancel', this._onPointerUp);
        };

        header.addEventListener('pointerdown', this._onPointerDown);
    }

    /**
     * End a drag in progress and remove the document-level listeners it holds,
     * however it ends: a normal pointerup/pointercancel, or `disable()` cutting
     * the panel down mid-drag.
     */
    _endDrag() {
        document.removeEventListener('pointermove', this._onPointerMove);
        document.removeEventListener('pointerup', this._onPointerUp);
        document.removeEventListener('pointercancel', this._onPointerUp);
        if (this.isDragging) {
            this.isDragging = false;
            if (this._dragHeader) this._dragHeader.style.cursor = 'grab';
        }
    }

    /** Read the shared hidden-characters record and draw with it (a failed read hides nobody) */
    async _reloadHidden() {
        this._hidden = await readHiddenCharacters();
        this._updateDisplay();
    }

    /**
     * Update the display with current snapshot data
     */
    _updateDisplay() {
        if (!this.bodyEl) return;

        // A hidden character stays out until it has been played since: the snapshot's own `timestamp` (when
        // that character's queue was taken) or this device's last look at the queue is later than when it was
        // hidden. The look matters because an unchanged queue is not written again for an hour. A snapshot a
        // sync pull wrote keeps the timestamp it was taken with and is no look, so it brings nobody back
        const all = queueSnapshot.getOtherCharacterSnapshots();
        const snapshots = all.filter((snap) => {
            const playedAt = Math.max(snap.timestamp || 0, queueSnapshot.getSeenAt(snap.characterId));
            return !isHiddenNow(this._hidden, snap.characterId, playedAt);
        });
        const hiddenCount = all.length - snapshots.length;

        this._idleCount = { idle: 0, total: snapshots.length };
        if (snapshots.length === 0) {
            this._syncStatusLine();
            this.bodyEl.innerHTML = `<div style="color:#666; font-size:11px; text-align:center; padding:4px 0;">
                No other character data yet.<br>Switch characters to capture queue state.
            </div>`;
            this._appendHiddenLine(hiddenCount);
            return;
        }

        // Sort by character name
        snapshots.sort((a, b) => a.characterName.localeCompare(b.characterName));

        const capTrusted = offlineCapTrusted();
        let html = '';
        for (const snap of snapshots) {
            const elapsed = (Date.now() - snap.timestamp) / 1000;
            // How current the reading is: the later of the snapshot and this device's last look at the queue.
            // The time left still counts from the snapshot itself
            const seenAt = queueSnapshot.getSeenAt(snap.characterId);
            const lastSeen = Math.max(snap.timestamp, seenAt);
            const ageMs = Math.max(0, Date.now() - lastSeen);
            // A queue that outlasts the offline hour cap counts down to the cap, where the game stops it
            const {
                seconds: remaining,
                isLowerBound,
                offlineStopSeconds,
                pastEstimate,
                longestLeft,
                probablyFinished,
            } = queueTimeLeft(snap, elapsed, seenAt, capTrusted);
            const stopsAtOfflineCap = offlineStopSeconds !== undefined;
            const isStale = ageMs > STALE_THRESHOLD;
            const isExpanded = this._expandedChars.has(String(snap.characterId));
            const relativeAge = formatRelativeTime(ageMs);
            const ageLabel = relativeAge === 'Just now' ? 'just now' : `${relativeAge} ago`;

            // Color coding
            let dotColor;
            if (snap.actions.length === 0 && !snap.hasUnknownAction) {
                dotColor = '#666'; // No actions = grey
            } else if (remaining <= 0 && isLowerBound) {
                dotColor = '#666'; // Grey — counted work with no estimate may still be running
            } else if (pastEstimate) {
                dotColor = '#f39c12'; // Yellow: an enhancing run past its average, not known to have ended
            } else if (remaining <= 0 && !snap.hasInfiniteAction) {
                dotColor = '#e74c3c'; // Red — likely idle (or stopped at the offline cap)
            } else if (remaining < 1800 && !snap.hasInfiniteAction && !isLowerBound) {
                dotColor = '#f39c12'; // Yellow — less than 30 min
            } else {
                dotColor = '#2ecc71'; // Green — more than 30 min or infinite
            }

            // Idle: nothing queued, or the queue has run out (a lower bound or an infinite action may still run)
            if (dotColor === '#e74c3c' || (snap.actions.length === 0 && !snap.hasUnknownAction)) {
                this._idleCount.idle += 1;
            }

            // Time display
            let timeDisplay;
            if (snap.actions.length === 0 && !snap.hasUnknownAction) {
                timeDisplay = 'Idle';
            } else if (remaining <= 0 && isLowerBound) {
                // A lower bound of zero is vacuous ("at least nothing"), so "?" says it better than "≥ 0s"
                timeDisplay = '?';
            } else if (snap.hasInfiniteAction && remaining <= 0) {
                timeDisplay = '∞';
            } else if (pastEstimate) {
                timeDisplay = 'Past estimate';
            } else if (probablyFinished) {
                timeDisplay = 'Probably done';
            } else if (remaining <= 0 && stopsAtOfflineCap) {
                // Stopped, not finished: work is left that runs once the character is played again
                timeDisplay = 'Offline limit';
            } else if (remaining <= 0) {
                timeDisplay = 'Done';
            } else {
                timeDisplay = `${isLowerBound ? '≥ ' : ''}${timeReadable(remaining)}`;
                if (snap.hasInfiniteAction) {
                    timeDisplay += ' + ∞';
                }
            }

            html += `<div style="margin-bottom:6px;">`;
            const confirming = String(this._confirmHideId) === String(snap.characterId);
            html += `<div style="display:flex; ${confirming ? 'flex-wrap:wrap; ' : ''}align-items:center; gap:6px; cursor:pointer;" data-char-id="${snap.characterId}">`;
            html += `<span style="width:8px; height:8px; border-radius:50%; background:${dotColor}; flex-shrink:0;"></span>`;
            html += `<span style="font-weight:600; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${this._escapeHtml(snap.characterName)}</span>`;
            const capTitle = stopsAtOfflineCap
                ? ` title="Stops at the offline progress limit (${snap.offlineHourCap}h after leaving)"`
                : pastEstimate
                  ? ` title="Running past the estimate: enhancing can take more attempts than average (${longestLeftText(longestLeft)})"`
                  : probablyFinished
                    ? ' title="Past three times the estimate: enhancing runs rarely last this long"'
                    : '';
            html += `<span style="color:#aaa; font-size:11px; white-space:nowrap;"${capTitle}>${timeDisplay}</span>`;
            html += `<span style="color:${GAME_COLORS.textDim}; font-size:10px;">${isExpanded ? '▾' : '▸'}</span>`;
            // Hiding is by hand, in two presses, and deletes nothing; the live character is never listed here
            if (confirming) {
                // A line of its own: on one line the question pushed Yes and No past the panel's edge
                html += `<span style="font-size:10px; flex-basis:100%; text-align:right;">`;
                html += `Hide it? History is kept; it returns when played. `;
                html += `<a data-qm-hide-yes="${snap.characterId}" style="color:#e74c3c; cursor:pointer;">Yes</a> / `;
                html += `<a data-qm-hide-no="${snap.characterId}" style="color:#aaa; cursor:pointer;">No</a></span>`;
            } else {
                html += `<span data-qm-hide="${snap.characterId}" title="Hide this character from the list (its history is kept)" style="color:#666; font-size:11px; cursor:pointer; padding:0 2px;">✕</span>`;
            }
            html += `</div>`;
            html += `<div class="toolasha-qm-age" style="color:${isStale ? '#f39c12' : '#666'}; font-size:10px; margin-left:14px; margin-top:2px;">Updated ${ageLabel}${isStale ? ' · stale' : ''}</div>`;

            // Expanded action details
            if (isExpanded && snap.actions.length > 0) {
                html += `<div style="margin-left:14px; margin-top:4px; font-size:11px; color:#999;">`;
                // Actions run sequentially — consume elapsed time through the queue in order. Offline the game
                // runs no further than the cap, so the rows behind it keep their time
                let remainingElapsed = Math.max(0, stopsAtOfflineCap ? Math.min(elapsed, offlineStopSeconds) : elapsed);
                // Every row ahead is finished (so the next untimed row is the one running), and whether
                // an untimed row has started: nothing behind it can be dated then
                // The same time spent through each row's likely and longest run: probably and surely done
                let likelyElapsed = remainingElapsed;
                let surelyElapsed = remainingElapsed;
                let priorDone = true;
                let noEstimate = false;
                const capEnd = capTrusted ? offlineCapEnd(snap, seenAt) : null;
                const capLeft = capEnd === null ? Infinity : (capEnd - Date.now()) / 1000;
                for (const action of snap.actions) {
                    let actionTimeStr;
                    if (action.isInfinite) {
                        actionTimeStr = '∞';
                        remainingElapsed = 0; // nothing after an infinite action has started
                        priorDone = false;
                    } else if (noEstimate) {
                        actionTimeStr = '?';
                    } else if (action.estimatedSeconds !== null) {
                        const actionRemaining = Math.max(0, action.estimatedSeconds - remainingElapsed);
                        remainingElapsed = Math.max(0, remainingElapsed - action.estimatedSeconds);
                        const { likely, longest } = rowEndBounds(action);
                        const isDone = surelyElapsed >= longest;
                        const isLikelyDone = likelyElapsed >= likely;
                        const rowLeft = Math.min(longest - surelyElapsed, capLeft);
                        surelyElapsed = Math.max(0, surelyElapsed - longest);
                        likelyElapsed = Math.max(0, likelyElapsed - likely);
                        if (actionRemaining > 0) actionTimeStr = timeReadable(actionRemaining);
                        else if (isDone) actionTimeStr = 'Done';
                        else if (isLikelyDone) actionTimeStr = 'Probably done';
                        // At the offline cap the run has stopped, so nothing more can come of it
                        else actionTimeStr = `Past estimate${rowLeft > 0 ? `, ${longestLeftText(rowLeft)}` : ''}`;
                        if (actionRemaining > 0) priorDone = false;
                    } else {
                        actionTimeStr = '?';
                        if (priorDone) noEstimate = true;
                        priorDone = false;
                        remainingElapsed = 0; // unknown duration — nothing after it has started
                    }

                    const countStr = action.hasMaxCount ? `${action.currentCount}/${action.maxCount}` : '';

                    html += `<div style="display:flex; justify-content:space-between; gap:8px; padding:1px 0;">`;
                    html += `<span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${this._escapeHtml(action.actionName)}</span>`;
                    html += `<span style="white-space:nowrap; color:${GAME_COLORS.textDim};">${countStr ? countStr + ' · ' : ''}${actionTimeStr}</span>`;
                    html += `</div>`;
                }
                html += `</div>`;
            }

            html += `</div>`;
        }

        this.bodyEl.innerHTML = html;

        const onTarget = (selector, handler) => {
            for (const node of this.bodyEl.querySelectorAll(selector)) {
                node.addEventListener('click', (event) => {
                    event.stopPropagation();
                    handler(node);
                });
            }
        };
        onTarget('[data-qm-hide]', (node) => {
            this._confirmHideId = node.dataset.qmHide;
            this._updateDisplay();
        });
        onTarget('[data-qm-hide-no]', () => {
            this._confirmHideId = null;
            this._updateDisplay();
        });
        onTarget('[data-qm-hide-yes]', async (node) => {
            const characterId = node.dataset.qmHideYes;
            this._confirmHideId = null;
            // A write that fails changes nothing on screen: the list is redrawn from what is stored
            await hideCharacter(characterId);
            await this._reloadHidden();
        });
        this._appendHiddenLine(hiddenCount);

        this._syncStatusLine();

        // Attach click handlers for expand/collapse
        const charRows = this.bodyEl.querySelectorAll('[data-char-id]');
        for (const row of charRows) {
            row.addEventListener('click', () => {
                const charId = row.dataset.charId;
                if (this._expandedChars.has(charId)) {
                    this._expandedChars.delete(charId);
                } else {
                    this._expandedChars.add(charId);
                }
                this._updateDisplay();
            });
        }
    }

    /**
     * The folded header's line: how many of the other characters listed are idle, from the last draw.
     * @returns {string|null}
     */
    _minimizedSummary() {
        const count = this._idleCount;
        if (!count || count.total === 0) return 'No other characters';
        return count.idle === 0 ? `All ${count.total} busy` : `${count.idle} of ${count.total} idle`;
    }

    /** Show the status line in the header while the panel is folded, hide it otherwise. */
    _syncStatusLine() {
        const line = this.panel?.querySelector('#toolasha-qm-status');
        if (!line) return;
        let text = null;
        if (this.collapsed) {
            try {
                text = this._minimizedSummary();
            } catch (error) {
                console.error('[QueueMonitor] Status line failed:', error);
            }
        }
        line.textContent = text || '';
        line.title = text || '';
        line.style.display = this.collapsed && text ? '' : 'none';
    }

    /**
     * "N hidden · Show" under the list, when any character is hidden.
     * @param {number} hiddenCount - How many are left out
     */
    _appendHiddenLine(hiddenCount) {
        if (!(hiddenCount > 0) || !this.bodyEl) return;
        const line = document.createElement('div');
        line.style.cssText = 'color:#888; font-size:10px; margin-top:4px;';
        const show = document.createElement('a');
        show.textContent = 'Show';
        show.dataset.qmShowHidden = '1';
        show.style.cssText = 'color:#8ab4f8; cursor:pointer;';
        show.addEventListener('click', async () => {
            await showAllCharacters();
            await this._reloadHidden();
        });
        line.append(`${hiddenCount} hidden · `, show);
        this.bodyEl.appendChild(line);
    }

    /**
     * Escape HTML special characters
     * @param {string} str
     * @returns {string}
     */
    _escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }
}

const queueMonitorUI = new QueueMonitorUI();
export default queueMonitorUI;
