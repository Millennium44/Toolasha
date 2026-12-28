/**
 * The shrine upgrade planner, popped out of the guild credit exchange into a panel of its own.
 *
 * The exchange window is small, does not grow for added content, and closes after every exchange, so the planner
 * inside it is a 260px scroll box that vanishes mid-walk. The pop-out is the same planner (built by
 * guild-credit-value.js into this panel's body) in a movable, resizable panel that stays open; the copy in the
 * window stays too. Its walker presses Exchange only while an exchange window is open.
 *
 * Position and size are remembered under one geometry key; double-clicking the grip goes back to the designed size
 * (clearSize, so the position stays).
 */

import config from '../../core/config.js';
import { makeDraggable, makeResizable, panelHeightCap } from '../../utils/floating-panel.js';
import { restoreGeometry, saveGeometry, clearSize } from '../../utils/panel-geometry.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';

export const POPOUT_GEOMETRY_KEY = 'guildShrinePlannerPopout';
export const POPOUT_CLASS = 'mwi-shrine-planner-popout';
// Room for the walker bar and the plan below it without scrolling, clamped to the viewport
const DEFAULT_SIZE = { width: 420, height: 600 };
const MIN_SIZE = { width: 300, height: 200 };

/**
 * Open the pop-out, or raise it if it is already open.
 * @param {Object} options
 * @param {Function} options.onClose - Called once when the panel is closed (its ✕, or `close()`)
 * @param {Object|null} [existing] - The handle a previous call returned, when one may still be open
 * @returns {{panel: HTMLElement, body: HTMLElement, close: Function, isOpen: Function}}
 */
export function openShrinePlannerPopout({ onClose }, existing = null) {
    if (existing?.isOpen()) {
        bringPanelToFront(existing.panel);
        return existing;
    }

    const panel = document.createElement('div');
    panel.className = POPOUT_CLASS;
    Object.assign(panel.style, {
        position: 'fixed',
        top: '80px',
        right: '40px',
        zIndex: String(config.Z_FLOATING_PANEL),
        width: `min(${DEFAULT_SIZE.width}px, 92vw)`,
        height: panelHeightCap(DEFAULT_SIZE.height, 0.85),
        ...GAME_FRAME,
        color: '#e0e0e0',
        fontSize: '12px',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
    });

    const header = document.createElement('div');
    Object.assign(header.style, {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: '8px',
        cursor: 'move',
        padding: '6px 8px 6px 11px',
        borderBottom: `1px solid ${GAME_COLORS.border}`,
        userSelect: 'none',
        color: GAME_COLORS.heading,
        fontWeight: 'bold',
    });
    const title = document.createElement('span');
    title.textContent = 'Shrine Upgrade Planner';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mwi-shrine-popout-close';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Close the pop-out (the planner in the exchange window stays)';
    Object.assign(closeBtn.style, {
        background: 'none',
        border: 'none',
        color: '#e0e0e0',
        cursor: 'pointer',
        fontSize: '13px',
        padding: '2px 5px',
    });
    header.appendChild(title);
    header.appendChild(closeBtn);
    panel.appendChild(header);

    const body = document.createElement('div');
    body.className = 'mwi-shrine-popout-body';
    Object.assign(body.style, {
        flex: '1',
        minHeight: '0',
        overflowY: 'auto',
        overflowX: 'hidden',
        padding: '6px 8px',
    });
    panel.appendChild(body);

    let open = true;
    const detachDrag = makeDraggable(panel, header, (position) => {
        saveGeometry(POPOUT_GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
    });
    const detachResize = makeResizable(panel, {
        minWidth: MIN_SIZE.width,
        minHeight: MIN_SIZE.height,
        // The opening height is a cap on the visible viewport; a drag sets a plain height instead
        onStart: (el) => {
            el.style.maxHeight = 'none';
        },
        onResize: (size) => saveGeometry(POPOUT_GEOMETRY_KEY, size),
        onReset: () => {
            panel.style.width = `min(${DEFAULT_SIZE.width}px, 92vw)`;
            panel.style.height = panelHeightCap(DEFAULT_SIZE.height, 0.85);
            clearSize(POPOUT_GEOMETRY_KEY);
        },
    });

    document.body.appendChild(panel);
    registerFloatingPanel(panel);
    restoreGeometry(panel, POPOUT_GEOMETRY_KEY, MIN_SIZE);

    const handle = {
        panel,
        body,
        isOpen: () => open && panel.isConnected,
        close: () => {
            if (!open) return;
            open = false;
            detachDrag?.();
            detachResize?.();
            unregisterFloatingPanel(panel);
            panel.remove();
            onClose?.();
        },
    };
    closeBtn.addEventListener('pointerdown', (event) => event.stopPropagation());
    closeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        handle.close();
    });
    return handle;
}
