/**
 * Simple panel
 *
 * The floating-panel shell, once.
 *
 * Every panel in this script wants the same six things: a header you can drag
 * by, a close button, a scrolling body, a resize grip, a remembered position and
 * a refresh on a timer. Written out per panel that is six chances to open
 * somewhere unreachable, and it has already happened.
 *
 * What differs between panels is only what fills the body, so that is the only
 * thing a caller supplies.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import {
    registerFloatingPanel,
    unregisterFloatingPanel,
    bringPanelToFront,
    isPanelFrontmost,
    cascadedPanelPosition,
} from './panel-z-index.js';
import { makeDraggable, makeResizable } from './floating-panel.js';
import { restoreGeometry, saveGeometry, saveOpenState, reopenIfLeftOpen } from './panel-geometry.js';
import { attachMinimize } from './panel-minimize.js';
import { registerEscapeClose } from './panel-escape.js';
import { ROW_COLORS } from './overlay-format.js';
import { GAME_COLORS, GAME_FRAME } from './game-look.js';
import { fitValueToBox } from './wrap-long-value.js';

const DEFAULT_REFRESH_MS = 3000;

/** What a list holds, so a scroll position is only carried to the same list and not to another one */
function listShape(select) {
    const options = select.options;
    return `${options.length}|${options[0]?.value}|${options[options.length - 1]?.value}`;
}

/**
 * @param {Object} definition - What makes this panel itself
 * @param {string} definition.id - DOM id and geometry key
 * @param {string} definition.title - Header text
 * @param {{width: number, height: number}} definition.size - Opening size
 * @param {Function} definition.draw - `(body, panel) => void`, called each refresh
 * @param {string} [definition.accent] - Accepted so callers keep working; the frame, header and title no longer
 *   take a color from it (the game's own look is neutral)
 * @param {number} [definition.refreshMs] - How often to redraw
 * @param {Function} [definition.summary] - `() => string|null`, the one-line status shown in the header while the
 *   panel is folded (see attachMinimize). Nothing is shown when it is absent, throws or returns null.
 * @param {Function} [definition.header] - `(slot) => void`, fills a small slot in the header beside the title.
 *   Redrawn with the body and, unlike it, while the panel is minimized too: the header is what a minimized
 *   panel still shows. Absent by default, and then there is no slot
 * @returns {Object} A panel with `show`, `hide`, `toggle` and `setTitle`
 */
export function createPanel({
    id,
    title: openingTitle,
    size,
    draw,
    // Accepted so a caller that still passes one works; it no longer colors anything
    accent: _accent,
    refreshMs = DEFAULT_REFRESH_MS,
    header: drawHeader = null,
    summary = null,
}) {
    // Not a constant: a panel that can be pointed at more than one subject has
    // to be able to say which one it is currently about
    let title = openingTitle;
    let panel = null;
    let bodyEl = null;
    let headingEl = null;
    let headerSlotEl = null;
    let refreshId = null;
    let detachDrag = null;
    let detachResize = null;
    let minimizeCtl = null;
    let escapeReg = null;
    // Set by `destroy()`. A released shell must not be reopenable: the handle
    // may still be reachable from a stale closure, and reopening one would put
    // a panel on screen that nothing is listening for the character switch on.
    let destroyed = false;

    /** Fill the header slot, if the panel has one; a failure empties it rather than the panel */
    function renderHeader() {
        if (!headerSlotEl) return;
        headerSlotEl.replaceChildren();
        try {
            drawHeader(headerSlotEl, panel);
        } catch (error) {
            console.error(`[Panel] ${title} header could not be drawn:`, error);
            headerSlotEl.replaceChildren();
        }
    }

    /** Draw, or say which panel could not be drawn */
    function render() {
        if (!bodyEl) return;
        renderHeader();

        // replaceChildren empties the body, which clamps its scrollTop to 0, and
        // the rebuilt list boxes start at the top with no focus. A redraw that
        // lands mid-interaction (a button click, a price refresh) would otherwise
        // throw the reader back to the top of the panel and of every list in it.
        // Lists are matched by position, as a redraw rebuilds them in order.
        const bodyTop = bodyEl.scrollTop;
        const selects = [...bodyEl.querySelectorAll('select')];
        const listTops = selects.map((select) => select.scrollTop);
        const listShapes = selects.map((select) => listShape(select));
        const focusedList = selects.indexOf(document.activeElement);

        // Rich controls opt in by stable key. Keep their focus and search caret as well as
        // their scroll position; positional select matching remains unchanged for older panels.
        const controls = new Map(
            [...bodyEl.querySelectorAll('[data-panel-control]')].map((control) => [
                control.dataset.panelControl,
                {
                    shape: control.dataset.panelShape,
                    top: control.scrollTop,
                    focused: control === document.activeElement,
                    start: control.selectionStart,
                    end: control.selectionEnd,
                    direction: control.selectionDirection,
                },
            ])
        );

        bodyEl.replaceChildren();

        try {
            draw(bodyEl, panel);
        } catch (error) {
            console.error(`[Panel] ${title} could not be drawn:`, error);
            const failed = document.createElement('div');
            failed.textContent = `This could not be drawn: ${error.message}`;
            failed.style.color = ROW_COLORS.bad;
            bodyEl.appendChild(failed);
        }

        bodyEl.scrollTop = bodyTop;
        const rebuilt = [...bodyEl.querySelectorAll('select')];
        if (rebuilt.length === selects.length) {
            rebuilt.forEach((select, index) => {
                if (listShape(select) === listShapes[index]) select.scrollTop = listTops[index];
            });
            if (focusedList >= 0) rebuilt[focusedList].focus({ preventScroll: true });
        }
        for (const control of bodyEl.querySelectorAll('[data-panel-control]')) {
            const saved = controls.get(control.dataset.panelControl);
            if (!saved) continue;
            if (saved.shape === control.dataset.panelShape) control.scrollTop = saved.top;
            if (saved.focused) {
                control.focus({ preventScroll: true });
                if (typeof saved.start === 'number' && typeof control.setSelectionRange === 'function') {
                    control.setSelectionRange(saved.start, saved.end, saved.direction);
                }
            }
        }
    }

    /**
     * The timed redraw, which leaves a control being used alone.
     *
     * A refresh rebuilds the whole body, and rebuilding a `<select>` closes its
     * dropdown. Scroll through a long list of equipment for more than a few
     * seconds and the list shuts under the pointer — which reads as the panel
     * refusing to be used rather than as a redraw. A control the pointer or the
     * keyboard is in is a control somebody is in the middle of.
     *
     * It also leaves alone a panel nobody can see. A hidden tab and a minimized
     * panel both redraw a body that is not on screen; with twenty-odd of these
     * shells alive that is twenty rebuilds a few seconds apart for nothing. Both
     * states end by drawing again — `show`/expand re-renders, and the interval
     * picks the panel back up on the next tick once the tab is visible.
     */
    function refresh() {
        if (document.hidden) return;
        if (minimizeCtl?.collapsed) {
            renderHeader();
            return;
        }

        const active = document.activeElement;
        const busy =
            panel?.contains(active) &&
            (['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName) ||
                active.matches('[data-panel-control][role="listbox"]'));
        if (busy) return;

        render();
    }

    /**
     * Whether the panel is on the page, as opposed to merely held.
     *
     * These two are not the same thing, which `show()` has always known and
     * `toggle()` did not: the shell keeps its element in a closure, and anything
     * that detaches that element without going through `hide()` — an outside
     * teardown, or a `create()` that threw before the append — leaves a handle
     * to a panel nobody can see. Asking the document instead of the closure is
     * the difference between a link that opens a panel and one that appears to
     * do nothing at all.
     *
     * @returns {boolean}
     */
    function isOpen() {
        return Boolean(panel && document.body?.contains(panel));
    }

    function create() {
        panel = document.createElement('div');
        panel.id = `toolasha-${id}-panel`;
        // Not a fixed corner. Every panel used to open at the same coordinates,
        // so two panels the user had never dragged sat exactly on top of one
        // another and the one underneath may as well not have opened. Saved
        // geometry still wins — `restoreGeometry` below overwrites this — so
        // this only ever places a panel nobody has placed themselves.
        const opening = cascadedPanelPosition(size);
        Object.assign(panel.style, {
            position: 'fixed',
            top: `${opening.top}px`,
            left: `${opening.left}px`,
            zIndex: String(config.Z_FLOATING_PANEL),
            width: `${size.width}px`,
            height: `${size.height}px`,
            ...GAME_FRAME,
            color: GAME_COLORS.text,
            fontSize: '12px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            alignItems: 'center',
            cursor: 'move',
            padding: '7px 8px 7px 11px',
            borderBottom: `1px solid ${GAME_COLORS.border}`,
            userSelect: 'none',
            flex: '0 0 auto',
        });

        headingEl = document.createElement('span');
        headingEl.textContent = title;
        Object.assign(headingEl.style, { fontWeight: '600', color: GAME_COLORS.text, flex: '1' });

        const close = document.createElement('button');
        close.textContent = '✕';
        Object.assign(close.style, {
            background: 'none',
            border: 'none',
            color: GAME_COLORS.text,
            cursor: 'pointer',
            fontSize: '13px',
            padding: '2px 4px',
        });
        close.addEventListener('click', (event) => {
            event.stopPropagation();
            api.hide();
        });

        if (typeof drawHeader === 'function') {
            headerSlotEl = document.createElement('span');
            headerSlotEl.dataset.panelHeaderSlot = 'true';
            Object.assign(headerSlotEl.style, {
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                marginRight: '4px',
                fontSize: '11px',
                fontWeight: '400',
                flex: '0 0 auto',
            });
            header.append(headingEl, headerSlotEl, close);
        } else {
            header.append(headingEl, close);
        }
        panel.appendChild(header);

        bodyEl = document.createElement('div');
        Object.assign(bodyEl.style, {
            flex: '1',
            overflow: 'auto',
            padding: '8px',
            display: 'flex',
            flexDirection: 'column',
            gap: '7px',
            fontVariantNumeric: 'tabular-nums',
        });
        panel.appendChild(bodyEl);

        minimizeCtl = attachMinimize({
            panel,
            header,
            body: bodyEl,
            panelKey: id,
            beforeEl: close,
            defaultHeight: size.height,
            summary,
            // Expanding shows a body that stopped refreshing while folded, so
            // it is redrawn on the way out rather than a refresh interval later.
            onToggle: (collapsed) => {
                if (!collapsed) render();
            },
        });

        detachDrag = makeDraggable(panel, header, (position) => {
            saveGeometry(id, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        detachResize = makeResizable(panel, {
            minWidth: 280,
            minHeight: 160,
            onResize: (next) => saveGeometry(id, next),
        });

        document.body.appendChild(panel);
        registerFloatingPanel(panel);
        // Escape closes the panel in front, and a brand-new panel is in front
        escapeReg = registerEscapeClose(() => api.hide());
        restoreGeometry(panel, id, { width: 280, height: 160 });

        render();
        refreshId = setInterval(refresh, refreshMs);
    }

    const api = {
        show({ remember = true } = {}) {
            if (destroyed) return;
            if (remember) saveOpenState(id, true);
            if (panel && document.body.contains(panel)) {
                bringPanelToFront(panel);
                // Escape's idea of "in front" has to follow the eye's
                escapeReg?.raise();
                return;
            }
            // Held but no longer in the document — torn down rather than
            // abandoned, or its refresh timer and its listeners would still be
            // running and each reopen would leave another set behind
            if (panel) api.hide({ remember: false });

            // A shell that fails half-built must not keep the handle: the next
            // click would read it as an open panel and "close" something that
            // was never on screen, so one failure would kill the control that
            // opens it for the rest of the session.
            try {
                create();
            } catch (error) {
                console.error(`[Panel] ${title} could not be opened:`, error);
                api.hide({ remember: false });
                return;
            }

            // A new panel opens at the base z-index, which is *underneath* every
            // panel that has been raised since the page loaded — so the panel you
            // just asked for appears behind the ones you did not
            bringPanelToFront(panel);
        },
        hide({ remember = true } = {}) {
            if (remember) saveOpenState(id, false);
            clearInterval(refreshId);
            refreshId = null;
            detachDrag?.();
            detachResize?.();
            detachDrag = null;
            detachResize = null;
            minimizeCtl?.destroy();
            minimizeCtl = null;
            escapeReg?.release();
            escapeReg = null;

            if (!panel) return;
            unregisterFloatingPanel(panel);
            panel.remove();
            panel = null;
            bodyEl = null;
            headingEl = null;
            headerSlotEl = null;
        },
        toggle() {
            if (isOpen()) api.hide();
            else api.show();
        },
        /**
         * Let the shell go, subscription and all.
         *
         * `hide()` closes a panel that is expected to open again, so it leaves
         * the character-switch subscription in place — that subscription is
         * what brings a panel back for the arriving character. A caller that
         * builds its shell inside `initialize()` and drops the handle in its
         * teardown needs the other thing: a switch tears the feature down and
         * initialises it again, so a dropped shell's subscription stays on the
         * bus with nothing left holding the handle, and the next shell adds
         * another. One panel's worth of listener per character switch, for the
         * life of the tab.
         *
         * Not remembered, for `hide`'s own reason: a teardown is not the user
         * closing the panel and must not be recorded as one. Idempotent, and
         * safe on a shell that was never shown.
         */
        destroy() {
            if (destroyed) return;
            destroyed = true;
            dataManager.off('character_switched', onCharacterSwitched);
            api.hide({ remember: false });
        },
        /**
         * Rename the panel, on screen and for the next time it opens.
         * @param {string} next - The new header text
         */
        setTitle(next) {
            if (!next) return;
            title = next;
            if (headingEl) headingEl.textContent = title;
        },
        render,
        /**
         * Whether the panel is on the page right now.
         *
         * Exposed because callers kept asking `api.panel` instead, which answers
         * a different question: the handle survives an element torn off the page
         * without going through `hide()`, so a truthy `panel` can mean "held but
         * invisible". A caller that redraws on the strength of it draws into
         * nothing and looks like a dead control.
         * @returns {boolean}
         */
        isOpen,
        /**
         * Whether the panel is folded to its header strip.
         *
         * Same reason as `isOpen`: a caller deciding what a click on its own
         * control should mean needs to know whether there is anything for the
         * user to see, and the fold lives in the minimize control's closure.
         * A minimized panel redrawn is as invisible as one that never opened.
         * @returns {boolean}
         */
        isMinimized() {
            return Boolean(isOpen() && minimizeCtl?.collapsed);
        },
        /**
         * Whether the panel is the front-most of the floating panels.
         *
         * Asks the z-index manager, which owns the stacking order, rather than
         * keeping a second idea of "in front" here. False for a panel that is
         * not on the page at all — nothing buried is in front.
         * @returns {boolean}
         */
        isFrontmost() {
            return Boolean(isOpen() && isPanelFrontmost(panel));
        },
        /**
         * Unfold a minimized panel, if it is one.
         *
         * The counterpart to `isMinimized` and, like it, exposed so a caller
         * that means "show me this" can say so without reaching into the
         * minimize control. A no-op on a panel that is already expanded.
         */
        expand() {
            if (minimizeCtl?.collapsed) minimizeCtl.setCollapsed(false);
        },
        /**
         * Fold the panel to its header strip, for a caller that needs what is behind it in view. Not remembered: a
         * panel closed or a page reloaded after it opens unfolded. A no-op on a panel closed or already folded.
         */
        minimize() {
            if (isOpen() && minimizeCtl && !minimizeCtl.collapsed) minimizeCtl.setCollapsed(true, { persist: false });
        },
        get panel() {
            return panel;
        },
    };
    // Reopen if it was open when the page was last left. Fire and forget, since
    // this is module scope and a storage read has no business holding it up —
    // the panel appears a moment after the rest of the page, which is what a
    // remembered panel looks like anyway.
    reopenIfLeftOpen(id, () => api.show({ remember: false }));

    // And again on every character switch. The open flags are per character, so
    // running this once at module scope meant the panels the *first* character
    // logged in as had left open were the only ones that ever came back. The
    // teardown is the other half and the reason `remember: false` matters: a
    // switch is not the user closing the panel, and recording it as one would
    // write the departing character's arrangement into the arriving character's
    // flags.
    const onCharacterSwitched = () => {
        api.hide({ remember: false });
        reopenIfLeftOpen(id, () => api.show({ remember: false }));
    };
    dataManager.on('character_switched', onCharacterSwitched);

    return api;
}

/**
 * A titled block to put lines in.
 *
 * @param {HTMLElement} body - Where it goes
 * @param {string} [title] - Heading
 * @param {string} [_accent] - Accepted so callers keep working; the heading is plain text now
 * @returns {HTMLElement}
 */
export function panelCard(body, title, _accent) {
    const card = document.createElement('div');
    Object.assign(card.style, {
        background: 'rgba(255, 255, 255, 0.04)',
        border: '1px solid rgba(255, 255, 255, 0.10)',
        borderRadius: '6px',
        padding: '7px 9px',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
    });

    if (title) {
        const heading = document.createElement('div');
        heading.textContent = title;
        Object.assign(heading.style, { color: GAME_COLORS.text, fontWeight: '600', marginBottom: '3px' });
        card.appendChild(heading);
    }
    body.appendChild(card);
    return card;
}

/**
 * A labelled figure on its own line.
 *
 * @param {string} label - What it is
 * @param {string} value - What it says
 * @param {string} [color] - Ink for the value
 * @param {string} [title] - Tooltip
 * @returns {HTMLElement}
 */
export function panelLine(label, value, color = '#e8ecf5', title = '') {
    const line = document.createElement('div');
    Object.assign(line.style, { display: 'flex', gap: '8px', alignItems: 'baseline' });

    const name = document.createElement('span');
    name.textContent = label;
    name.style.color = 'rgba(232, 236, 245, 0.5)';
    name.style.flex = '1 0 auto';

    // A figure stays on one line; a sentence wraps inside the card instead of
    // running past its edge
    const figure = document.createElement('span');
    figure.textContent = value;
    figure.style.color = color;
    fitValueToBox(figure, value);

    if (title) line.title = title;
    line.append(name, figure);
    return line;
}

/**
 * Something to say when there is nothing to show.
 * @param {string} text - What to say
 * @returns {HTMLElement}
 */
export function panelNote(text) {
    const note = document.createElement('div');
    note.textContent = text;
    note.style.color = 'rgba(232, 236, 245, 0.5)';
    return note;
}
