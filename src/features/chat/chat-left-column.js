/**
 * Chat Left Column
 *
 * Shows the game's own chat as a tall column left of the menu, so the game page gets the full height.
 *
 * Nothing React owns is moved and no inline size is written: one stylesheet takes the chat panel out of
 * the middle panel's flow (no ancestor up to the game panel is positioned, so it lands in the game
 * panel) and pushes the menu right by the same width. Every rule hangs off one selector that needs all
 * of the game's pieces, so a renamed class changes nothing at all. A collapsed chat is left out of that
 * selector, which hands it back to the game's own strip under the page, tabs, badges and expand button.
 *
 * The root class is only set while the window has room for every column; the game's own layout applies
 * below that. In the column, stamps are shortened (chat-short-times.js). The width is kept per device with the other panel sizes, and clamped by CSS, so a smaller
 * window never overwrites it.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import { allGeometry, clearSize, saveGeometry } from '../../utils/panel-geometry.js';
import { ChatShortTimes, shortTimesCss } from './chat-short-times.js';

const SETTING = 'chat_leftColumn';
const STYLE_ID = 'toolasha-chat-left-column';
const ROOT_CLASS = 'toolasha-chat-left';
const HANDLE_CLASS = 'toolasha-chat-left-handle';
const WIDTH_VAR = '--toolasha-chat-left-width';
const GEOMETRY_KEY = 'chatLeftColumn';

const DEFAULT_REM = 22;
const MIN_REM = 14;
/** The game's menu (15rem), middle panel (28.125rem) and items panel (22.5rem) minimums, plus gaps and gutter */
const RESERVED_REM = 67;
/** The game hides the items panel and reflows at 64rem and below (media queries count 16px to the rem) */
const NARROW_LAYOUT_PX = 1024;
const KEY_STEP_PX = 16;

const NAV = '[class*="GamePage_navPanel"]';
const CONTENT = '[class*="GamePage_contentPanel"]';
const MIDDLE = '[class*="GamePage_middlePanel"]';
const CHAT = '[class*="GamePage_chatPanel"]';
/** A channel's message list, the node that scrolls (chat-history-extender.js keeps it at the bottom too) */
const HISTORY = '[class*="ChatHistory_chatHistory"]';
const MESSAGE = '[class*="ChatMessage_chatMessage"]';

/** True only for a game panel holding every piece the layout moves, with the chat open */
export const LAYOUT_SCOPE =
    `[class*="GamePage_gamePanel"]:has(> ${NAV})` +
    `:has(> ${CONTENT} > ${MIDDLE} > [class*="GamePage_mainPanel"])` +
    `:has(> ${CONTENT} > ${MIDDLE}:not([class*="GamePage_chatCollapsed"]) > ${CHAT})`;

const SCOPE = `html.${ROOT_CLASS} ${LAYOUT_SCOPE}`;
const COLUMN = `${SCOPE} ${MIDDLE} > ${CHAT}`;

const CSS = `
.${HANDLE_CLASS} { display: none; }
${SCOPE} {
    --toolasha-chat-left-now: clamp(${MIN_REM}rem, var(${WIDTH_VAR}, ${DEFAULT_REM}rem), calc(100vw - ${RESERVED_REM}rem));
}
${SCOPE} > ${NAV} {
    margin-left: calc(var(--toolasha-chat-left-now) + var(--spacing-xs, 0.375rem)) !important;
}
${SCOPE} ${MIDDLE} > [class*="gutter-vertical"] { display: none !important; }
${SCOPE} ${MIDDLE} > [class*="GamePage_mainPanel"] { height: 100% !important; }
${COLUMN} {
    position: absolute !important; top: 0; bottom: 0; left: 0;
    width: var(--toolasha-chat-left-now) !important; height: auto !important; min-height: 0 !important;
    box-sizing: border-box; padding-right: 6px; overflow: hidden !important;
}
${COLUMN} > .${HANDLE_CLASS} {
    display: block; position: absolute; top: 0; bottom: 0; right: 0; width: 6px; z-index: 2;
    cursor: col-resize; touch-action: none; background: var(--color-midnight-500, #20243a);
}
${COLUMN} > .${HANDLE_CLASS}:hover,
${COLUMN} > .${HANDLE_CLASS}:focus-visible { background: var(--color-midnight-100, #565c8f); }
@media (pointer: coarse) {
    ${COLUMN} { padding-right: 14px; }
    ${COLUMN} > .${HANDLE_CLASS} { width: 14px; }
}
${COLUMN} [class*="TabsComponent_tabsContainer"] { flex-wrap: wrap; max-height: 40%; }
${COLUMN} [class*="TabsComponent_tabsContainer"] [class*="MuiTabs-root"],
${COLUMN} [class*="TabsComponent_tabsContainer"] [class*="MuiTabs-scroller"] { min-width: 0; }
${COLUMN} [class*="TabsComponent_tabsContainer"] [class*="MuiTabs-flexContainer"] { flex-wrap: wrap !important; }
${COLUMN} [class*="Chat_chatChannel__"],
${COLUMN} ${HISTORY} { min-width: 0; }
${COLUMN} ${MESSAGE} { overflow-wrap: anywhere; }
/* A row another script puts above its own channel's messages, such as a legend of names */
${COLUMN} [class*="Chat_chatChannel__"] > div:not([class*="Chat_"]):not(${HISTORY}) {
    flex-wrap: wrap; row-gap: 4px; min-width: 0;
}
${COLUMN} [class*="ChatMessage_linkContainer"] { max-width: 100%; }
${COLUMN} [class*="Chat_chatInputContainer"] form,
${COLUMN} [class*="Chat_chatInput__"] { min-width: 0; }
${shortTimesCss(COLUMN)}`;

/**
 * Whether the window has room for the column beside the game's minimum widths.
 * @param {number} windowWidth - `window.innerWidth`
 * @param {number} rootPx - Root font size in pixels
 * @returns {boolean} True when the column can be shown
 */
export function columnFits(windowWidth, rootPx) {
    return windowWidth > NARROW_LAYOUT_PX && windowWidth >= (RESERVED_REM + MIN_REM) * rootPx;
}

/**
 * The width the column takes: the chosen one (or the default) held within what the window allows.
 * The stylesheet's `clamp()` does the same.
 * @param {number|null} saved - Chosen width in pixels, null for the default
 * @param {number} windowWidth - `window.innerWidth`
 * @param {number} rootPx - Root font size in pixels
 * @returns {{width: number, min: number, max: number}} Pixels
 */
export function columnWidth(saved, windowWidth, rootPx) {
    const min = Math.round(MIN_REM * rootPx);
    const max = Math.max(min, Math.floor(windowWidth - RESERVED_REM * rootPx));
    const wanted = saved ?? DEFAULT_REM * rootPx;
    return { width: Math.round(Math.min(max, Math.max(min, wanted))), min, max };
}

function rootFontPx() {
    return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

function isAtBottom(channel) {
    return channel.scrollHeight - channel.scrollTop - channel.clientHeight < 50;
}

class ChatLeftColumn {
    constructor() {
        this.initialized = false;
        /** Bumped on every disable, so an initialize that was waiting on storage gives up */
        this.generation = 0;
        /** @type {number|null} The chosen width in pixels */
        this.width = null;
        this.handle = null;
        this.unregister = [];
        this.drag = null;
        /** @type {WeakMap<Element, boolean>} message list -> was the newest message in view */
        this.pinned = new WeakMap();
        this.times = new ChatShortTimes((list, change) => {
            const follow = this.pinned.get(list) ?? isAtBottom(list);
            if (change() && follow) list.scrollTop = list.scrollHeight;
        });

        this.onWindowResize = () => this.refresh();
        this.onScroll = (event) => {
            const target = event.target;
            if (target?.matches?.(HISTORY)) this.pinned.set(target, isAtBottom(target));
        };
        this.onPointerDown = (event) => this.startDrag(event);
        this.onPointerMove = (event) => this.moveDrag(event);
        this.onPointerUp = (event) => this.endDrag(event);
        this.onKeyDown = (event) => this.pressKey(event);
        this.onDoubleClick = (event) => this.reset(event);
    }

    async initialize() {
        if (this.initialized) return;
        if (!config.getSetting(SETTING)) return;
        this.initialized = true;
        const generation = this.generation;

        let saved = null;
        try {
            saved = (await allGeometry())[GEOMETRY_KEY]?.width ?? null;
        } catch (error) {
            console.error('[ChatLeftColumn] Reading the saved width failed:', error);
        }
        if (generation !== this.generation) return;

        this.width = Number.isFinite(saved) ? saved : null;
        window.addEventListener('resize', this.onWindowResize);
        document.addEventListener('scroll', this.onScroll, true);
        this.keepBottom(() => {
            addStyles(CSS, STYLE_ID);
            this.writeWidth();
            this.applyFit();
        });
        this.unregister = [
            domObserver.onClass('ChatLeftColumn', 'GamePage_chatPanel', (panel) => this.attach(panel)),
            domObserver.onReady('ChatLeftColumnCatchUp', () => this.attach(document.querySelector(CHAT))),
        ];
    }

    /**
     * Put the resize handle on a chat panel. The game draws a new panel on a redraw.
     * @param {Element|null} panel - The game's chat panel
     */
    attach(panel) {
        if (!this.initialized || !panel?.matches(CHAT)) return;
        if (!this.handle) this.handle = this.buildHandle();
        if (this.handle.parentElement !== panel) {
            this.endDrag();
            panel.appendChild(this.handle);
        }
        this.describeHandle();
        this.times.observe(panel);
    }

    buildHandle() {
        const handle = document.createElement('div');
        handle.className = HANDLE_CLASS;
        handle.tabIndex = 0;
        handle.setAttribute('role', 'separator');
        handle.setAttribute('aria-orientation', 'vertical');
        handle.setAttribute('aria-label', 'Chat column width');
        handle.title = 'Drag to resize the chat column · arrow keys work too · double-click to reset';
        handle.addEventListener('pointerdown', this.onPointerDown);
        handle.addEventListener('keydown', this.onKeyDown);
        handle.addEventListener('dblclick', this.onDoubleClick);
        return handle;
    }

    current() {
        return columnWidth(this.width, window.innerWidth, rootFontPx());
    }

    describeHandle() {
        if (!this.handle) return;
        const { width, min, max } = this.current();
        this.handle.setAttribute('aria-valuenow', String(width));
        this.handle.setAttribute('aria-valuemin', String(min));
        this.handle.setAttribute('aria-valuemax', String(max));
    }

    writeWidth() {
        const style = document.documentElement.style;
        if (this.width === null) style.removeProperty(WIDTH_VAR);
        else style.setProperty(WIDTH_VAR, `${this.width}px`);
    }

    applyFit() {
        document.documentElement.classList.toggle(ROOT_CLASS, columnFits(window.innerWidth, rootFontPx()));
    }

    /** The window changed: switch the layout on or off, and hold the newest message where it was in view */
    refresh() {
        this.applyFit();
        this.describeHandle();
        for (const channel of document.querySelectorAll(HISTORY)) {
            if (this.pinned.get(channel) !== false) channel.scrollTop = channel.scrollHeight;
        }
    }

    /**
     * Rewrapped lines move the bottom, so channels that showed it are put back there after a change.
     * @param {() => void} change - What alters the chat's width
     */
    keepBottom(change) {
        const atBottom = Array.from(document.querySelectorAll(HISTORY)).filter(isAtBottom);
        change();
        for (const channel of atBottom) {
            channel.scrollTop = channel.scrollHeight;
            this.pinned.set(channel, true);
        }
    }

    setWidth(px) {
        const { min, max } = this.current();
        this.width = Math.round(Math.min(max, Math.max(min, px)));
        this.keepBottom(() => this.writeWidth());
        this.describeHandle();
    }

    startDrag(event) {
        if (event.button !== 0 || this.drag) return;
        event.preventDefault();
        this.drag = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: this.current().width,
            moved: false,
        };
        try {
            this.handle.setPointerCapture?.(event.pointerId);
        } catch {
            // The pointer has already gone; the document listeners still end the drag
        }
        document.addEventListener('pointermove', this.onPointerMove);
        document.addEventListener('pointerup', this.onPointerUp);
        document.addEventListener('pointercancel', this.onPointerUp);
    }

    moveDrag(event) {
        if (!this.drag || event.pointerId !== this.drag.pointerId) return;
        const delta = event.clientX - this.drag.startX;
        // A tap or a double-click must not store a width
        if (!this.drag.moved && Math.abs(delta) < 4) return;
        this.drag.moved = true;
        this.setWidth(this.drag.startWidth + delta);
    }

    endDrag(event) {
        if (!this.drag || (event && event.pointerId !== this.drag.pointerId)) return;
        const { moved } = this.drag;
        this.drag = null;
        document.removeEventListener('pointermove', this.onPointerMove);
        document.removeEventListener('pointerup', this.onPointerUp);
        document.removeEventListener('pointercancel', this.onPointerUp);
        if (moved) saveGeometry(GEOMETRY_KEY, { width: this.width });
    }

    pressKey(event) {
        const { width, min, max } = this.current();
        const step = event.shiftKey ? KEY_STEP_PX * 4 : KEY_STEP_PX;
        const targets = { ArrowLeft: width - step, ArrowRight: width + step, Home: min, End: max };
        if (!(event.key in targets)) return;
        event.preventDefault();
        event.stopPropagation();
        this.setWidth(targets[event.key]);
        saveGeometry(GEOMETRY_KEY, { width: this.width });
    }

    reset(event) {
        event.preventDefault();
        this.width = null;
        this.keepBottom(() => this.writeWidth());
        this.describeHandle();
        clearSize(GEOMETRY_KEY);
    }

    disable() {
        this.generation += 1;
        this.endDrag();
        this.unregister.forEach((off) => off());
        this.unregister = [];
        window.removeEventListener('resize', this.onWindowResize);
        document.removeEventListener('scroll', this.onScroll, true);
        this.handle?.remove();
        this.handle = null;
        this.keepBottom(() => {
            document.documentElement.classList.remove(ROOT_CLASS);
            document.documentElement.style.removeProperty(WIDTH_VAR);
            removeStyles(STYLE_ID);
            this.times.stop();
        });
        this.pinned = new WeakMap();
        this.width = null;
        this.initialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const chatLeftColumn = new ChatLeftColumn();

export default chatLeftColumn;
