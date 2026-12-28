/**
 * Panel minimize
 *
 * A minimize control every floating panel can share.
 *
 * "Minimize" here is collapse-in-place: the window stays open and stays where it
 * is, but its body folds away so only the draggable header strip remains. It is
 * the answer to a screen with four panels up — you want the profit tile out of
 * the way for a moment without losing the tile, its position, or its running
 * refresh. The collapsed state is remembered per panel (in the shared geometry
 * record), so a panel left minimized reopens minimized after a refresh.
 *
 * The header, body, and close button differ per panel shell, so the caller hands
 * those in; everything else — the button, the fold, the persistence — is here.
 */

import { saveCollapsed, wasCollapsed, savedSize, clampPanelToViewport } from './panel-geometry.js';
import { hasCoarsePointer } from './mobile.js';

/** Smallest side of a header button under a finger */
const TOUCH_TARGET = '28px';

/** Shown on the button when the panel is open (click to fold it away). */
const MINIMIZE_GLYPH = '–'; // en dash
/** Shown when the panel is minimized (click to bring the body back). */
const RESTORE_GLYPH = '□'; // white square
// Phone widths: at or below this viewport width the status wraps onto its own row
const NARROW_VIEWPORT_PX = 600;
/** How often a collapsed panel's summary is re-read while its tab is visible. */
const SUMMARY_INTERVAL_MS = 2000;

/**
 * Let the game be used around a folded modal dialog.
 *
 * A modal's full-screen backdrop is dark and swallows every click; a dialog folded to its header strip should be
 * a small card in the corner instead. While folded the backdrop goes transparent and click-through (the dialog
 * itself stays clickable) and the card sits at the top; unfolding puts the backdrop back as it was.
 *
 * @param {HTMLElement|null} modal - The backdrop element
 * @param {HTMLElement|null} content - The dialog inside it
 * @param {boolean} collapsed - The new folded state (an `onToggle` argument)
 */
export function foldModalBackdrop(modal, content, collapsed) {
    if (!modal || !content) return;
    const props = [
        [modal, 'background', 'transparent'],
        [modal, 'pointer-events', 'none'],
        [modal, 'align-items', 'flex-start'],
        [content, 'pointer-events', 'auto'],
        [content, 'margin-top', '12px'],
    ];
    if (collapsed) {
        if (modal.dataset.mwiFolded === 'true') return;
        const saved = {};
        for (const [el, prop, value] of props) {
            saved[`${el === modal ? 'm' : 'c'}:${prop}`] = el.style.getPropertyValue(prop);
            el.style.setProperty(prop, value);
        }
        modal.dataset.mwiFolded = 'true';
        modal.dataset.mwiFoldedSaved = JSON.stringify(saved);
        return;
    }
    if (modal.dataset.mwiFolded !== 'true') return;
    let saved = {};
    try {
        saved = JSON.parse(modal.dataset.mwiFoldedSaved || '{}');
    } catch {
        saved = {};
    }
    for (const [el, prop] of props) {
        const was = saved[`${el === modal ? 'm' : 'c'}:${prop}`];
        if (was) el.style.setProperty(prop, was);
        else el.style.removeProperty(prop);
    }
    delete modal.dataset.mwiFolded;
    delete modal.dataset.mwiFoldedSaved;
}

/**
 * Give a panel a minimize button that folds it to its header.
 *
 * @param {Object} options
 * @param {HTMLElement} options.panel - The floating window
 * @param {HTMLElement} options.header - The header/drag strip (stays visible)
 * @param {HTMLElement|HTMLElement[]} options.body - The content region(s) to fold
 *   away. Panels with a single body pass the element; panels whose header and
 *   content are siblings (no wrapper) pass every non-header child as an array.
 * @param {string} options.panelKey - Stable key for persisting collapsed state
 * @param {HTMLElement} [options.beforeEl] - Insert the button before this header
 *   child (usually the close button); appended to the header otherwise
 * @param {number} [options.defaultHeight] - Expanded height to spring back to
 *   when there is no remembered size (e.g. reopened already-minimized)
 * @param {string} [options.accent] - Button ink
 * @param {Function} [options.onToggle] - Called with the new collapsed boolean
 * @param {Function} [options.summary] - Returns a one-line status string (or null) shown in the header
 *   while the panel is collapsed. Re-read on collapse, every couple of seconds while collapsed and the tab
 *   is visible, and when the caller calls `refreshSummary()`. A throw or a null/empty answer shows nothing.
 * @param {boolean} [options.restore=true] - Restore the persisted collapsed
 *   state on attach. Pass false for a panel that manages its own open lifecycle.
 * @returns {{button: HTMLElement, collapsed: boolean, setCollapsed: Function, refreshSummary: Function, destroy: Function}}
 */
export function attachMinimize({
    panel,
    header,
    body,
    panelKey,
    beforeEl = null,
    defaultHeight = null,
    accent = '#e8ecf5',
    onToggle = null,
    summary = null,
    restore = true,
}) {
    let collapsed = false;
    // Set the moment anything outside the delayed restore below changes this
    // panel's collapsed state, so that restore — reading storage, which can
    // answer long after the panel opened — knows its answer is stale and
    // drops it instead of overwriting whatever the user (or caller) already
    // did. Mirrors `markPanelInteracted` in panel-geometry.js, for the same
    // "slow read outlived by a fast click" race.
    let interacted = false;
    // The height to return to. Captured when folding an expanded panel, so a
    // panel resized before minimizing springs back to the size it was resized to.
    let expandedHeight = null;
    // Some panels set a CSS min-height inline; leaving it in place keeps a folded
    // panel that tall with an empty gap below the header. Neutralize it while
    // collapsed and put it back on expand.
    let expandedMinHeight = null;

    // One body or several sibling contents.
    const bodies = (Array.isArray(body) ? body : [body]).filter(Boolean);
    // Captured at collapse time, not attach time: a tabbed panel changes which of
    // its content siblings is visible as you use it, so expanding must restore the
    // visibility it had the moment it was folded — not the tab it opened on.
    let savedDisplays = null;

    const button = document.createElement('button');
    button.className = 'toolasha-minimize-btn';
    button.textContent = MINIMIZE_GLYPH;
    button.title = 'Minimize';
    Object.assign(button.style, {
        background: 'none',
        border: 'none',
        color: accent,
        cursor: 'pointer',
        fontSize: '15px',
        lineHeight: '1',
        padding: '2px 4px',
        marginRight: '2px',
    });

    // The collapsed-header status line. Built only when the caller supplies a summary.
    let summaryEl = null;
    let summaryTimer = null;
    if (typeof summary === 'function') {
        summaryEl = document.createElement('span');
        summaryEl.className = 'toolasha-minimize-summary';
        Object.assign(summaryEl.style, {
            display: 'none',
            flex: '1 1 0',
            minWidth: '0',
            margin: '0 8px',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: '12px',
            fontWeight: 'normal',
            color: '#9aa3b8',
            cursor: 'pointer',
        });
        // Same as clicking the restore button: unfold.
        summaryEl.addEventListener('click', (event) => {
            event.stopPropagation();
            interacted = true;
            apply(false);
        });
    }

    function stopSummaryTimer() {
        if (summaryTimer != null) {
            clearInterval(summaryTimer);
            summaryTimer = null;
        }
    }

    function isNarrowViewport() {
        return typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth <= NARROW_VIEWPORT_PX;
    }

    function refreshSummary() {
        if (!summaryEl) return;
        let text = null;
        if (collapsed) {
            try {
                text = summary();
            } catch (error) {
                console.error('[PanelMinimize] Summary failed:', error);
            }
        }
        const line = typeof text === 'string' ? text.trim() : '';
        summaryEl.textContent = line;
        summaryEl.title = line;
        const shown = collapsed && Boolean(line);
        const wrap = shown && isNarrowViewport();
        placeSummary(wrap);
        // -webkit-box is what lets the wrapped line clamp to two lines with an ellipsis
        summaryEl.style.display = !shown ? 'none' : wrap ? '-webkit-box' : '';
    }

    // On a phone the title and buttons leave the status a sliver, so it drops onto its own full-width row
    // under them (two lines, then an ellipsis). Desktop keeps the single line between title and buttons.
    let summaryWrapped = false;
    let headerWrapBefore = '';
    // Where the line sat before it moved, so it goes back to the same place
    let summaryHome = null;
    function placeSummary(wrap) {
        if (!summaryEl || wrap === summaryWrapped) return;
        summaryWrapped = wrap;
        if (wrap) {
            headerWrapBefore = header.style.flexWrap;
            header.style.flexWrap = 'wrap';
            summaryHome = { parent: summaryEl.parentNode, next: summaryEl.nextSibling };
            header.appendChild(summaryEl);
            // order: last, even in a header that reorders its other children for a phone
            Object.assign(summaryEl.style, {
                flex: '1 0 100%',
                margin: '2px 0 0',
                whiteSpace: 'normal',
                order: '9',
            });
            summaryEl.style.setProperty('-webkit-line-clamp', '2');
            summaryEl.style.setProperty('-webkit-box-orient', 'vertical');
        } else {
            header.style.flexWrap = headerWrapBefore;
            const home = summaryHome?.parent?.isConnected ? summaryHome : null;
            if (home) home.parent.insertBefore(summaryEl, home.next?.parentNode === home.parent ? home.next : null);
            else button.parentNode?.insertBefore(summaryEl, button);
            summaryHome = null;
            Object.assign(summaryEl.style, { flex: '1 1 0', margin: '0 8px', whiteSpace: 'nowrap', order: '' });
            summaryEl.style.removeProperty('-webkit-line-clamp');
            summaryEl.style.removeProperty('-webkit-box-orient');
        }
    }

    function syncSummary() {
        if (!summaryEl) return;
        refreshSummary();
        stopSummaryTimer();
        if (!collapsed) return;
        summaryTimer = setInterval(() => {
            // A closed panel stops its own timer: nothing else disposes it.
            if (!panel.isConnected) {
                stopSummaryTimer();
                return;
            }
            if (typeof document !== 'undefined' && document.hidden) return;
            refreshSummary();
        }, SUMMARY_INTERVAL_MS);
    }

    function grips() {
        return panel.querySelectorAll('.toolasha-resize-grip');
    }

    function apply(next, { persist = true } = {}) {
        const wasAlreadyThere = collapsed === Boolean(next);
        collapsed = Boolean(next);
        const gs = grips();
        // A no-op call — most often the delayed, fire-and-forget persisted-state
        // read landing after the user has already toggled the panel by hand —
        // still has to update the button glyph and persist idempotently below,
        // but must not repeat the fold/unfold bookkeeping. Re-running it while
        // already collapsed re-captures `savedDisplays` from the bodies' current
        // (already display:none) state, permanently overwriting what they looked
        // like before the *first* collapse; re-running it while already expanded
        // overwrites a still-visible body's display with '' when nothing was hidden
        // to restore.
        if (wasAlreadyThere) {
            button.textContent = collapsed ? RESTORE_GLYPH : MINIMIZE_GLYPH;
            button.title = collapsed ? 'Restore' : 'Minimize';
            panel.dataset.minimized = collapsed ? 'true' : 'false';
            if (persist && panelKey) saveCollapsed(panelKey, collapsed);
            if (onToggle) onToggle(collapsed);
            syncSummary();
            return;
        }
        if (collapsed) {
            if (expandedHeight == null) {
                expandedHeight = panel.style.height || (defaultHeight != null ? `${defaultHeight}px` : '');
            }
            if (expandedMinHeight == null) expandedMinHeight = panel.style.minHeight || '';
            savedDisplays = bodies.map((el) => el.style.display || '');
            bodies.forEach((el) => (el.style.display = 'none'));
            gs.forEach((g) => (g.style.display = 'none'));
            // A resize grip on a header-height strip is a handle to resize
            // nothing; the fixed height and any min-height also have to give way
            // or the folded panel keeps its full height with an empty gap under
            // the header.
            panel.style.height = 'auto';
            panel.style.minHeight = '0';
            button.textContent = RESTORE_GLYPH;
            button.title = 'Restore';
        } else {
            bodies.forEach((el, i) => (el.style.display = savedDisplays ? savedDisplays[i] : ''));
            savedDisplays = null;
            gs.forEach((g) => (g.style.display = ''));
            const back = expandedHeight || (defaultHeight != null ? `${defaultHeight}px` : '');
            if (back) panel.style.height = back;
            if (expandedMinHeight != null) panel.style.minHeight = expandedMinHeight;
            expandedHeight = null;
            expandedMinHeight = null;
            button.textContent = MINIMIZE_GLYPH;
            button.title = 'Minimize';
        }
        panel.dataset.minimized = collapsed ? 'true' : 'false';
        if (persist && panelKey) saveCollapsed(panelKey, collapsed);
        syncSummary();
        if (onToggle) onToggle(collapsed);
        if (!collapsed) holdInWindow();
    }

    /**
     * Fit the panel that has just unfolded into the window it unfolded in.
     *
     * The height it springs back to is the one it was folded at, or the stored one for a panel reopened
     * already minimized, and neither knows the window since: a panel folded on a tall window and unfolded on a
     * short one, or one saved on a desktop and reopened minimized on a phone, came back taller than the screen
     * with its last rows and its resize grip below the edge. Nothing else catches it, because the clamps on
     * open and on a window resize both measured the folded strip. Display only, like those: nothing is saved.
     */
    function holdInWindow() {
        try {
            clampPanelToViewport(panel);
        } catch (error) {
            console.error('[PanelMinimize] Holding an unfolded panel inside the window failed:', error);
        }
    }

    button.addEventListener('click', (event) => {
        event.stopPropagation();
        interacted = true;
        apply(!collapsed);
    });

    // Place the button immediately left of the close button, in whatever
    // container the close button actually lives in — some headers keep their
    // close inside a right-aligned sub-group, not as a direct header child.
    if (beforeEl && beforeEl.parentNode) {
        beforeEl.parentNode.insertBefore(button, beforeEl);
    } else {
        header.appendChild(button);
    }

    // This button and the close button beside it were under 20px high: too small to hit with a finger
    if (hasCoarsePointer()) {
        for (const target of [button, beforeEl]) {
            // A panel that already asked for a bigger target keeps it
            if (!target) continue;
            for (const side of ['minWidth', 'minHeight']) {
                // Only a pixel size at least as big counts: a button helper's compact min-height does not
                const asked = target.style[side];
                if (!(asked.endsWith('px') && parseFloat(asked) >= parseFloat(TOUCH_TARGET))) {
                    target.style[side] = TOUCH_TARGET;
                }
            }
        }
    }

    // The status line sits just before the buttons, after the title.
    if (summaryEl) button.parentNode.insertBefore(summaryEl, button);

    if (restore && panelKey) {
        // Fire-and-forget: reading storage has no business holding up the panel's
        // first paint. If it was left minimized, fold it a moment later — which is
        // what a remembered minimized panel looks like anyway. Seed expandedHeight
        // from the stored size so the first un-minimize springs to the right height.
        (async () => {
            try {
                if (!(await wasCollapsed(panelKey))) return;
                // Two await points below this one, and either can land after
                // the button was clicked or `setCollapsed` was called by hand —
                // that later action is the one that should stand.
                if (interacted || !panel.isConnected) return;
                const size = await savedSize(panelKey);
                if (interacted) return;
                if (size?.height) expandedHeight = `${size.height}px`;
                apply(true, { persist: false });
            } catch (error) {
                console.error('[PanelMinimize] Restoring minimized state failed:', error);
            }
        })();
    }

    return {
        button,
        get collapsed() {
            return collapsed;
        },
        // `persist: false` folds it for now without remembering it, for a caller getting the panel out of the way
        setCollapsed: (value, options) => {
            interacted = true;
            apply(Boolean(value), options);
        },
        refreshSummary,
        destroy: () => {
            stopSummaryTimer();
            summaryEl?.remove();
            button.remove();
        },
    };
}
