/**
 * Chat Left Column
 *
 * Shows the game's own chat as a tall column beside the game, so the game page gets the full height: left of
 * the menu, between the page and the inventory, or right of the inventory.
 *
 * Nothing React owns is moved and no inline size is read or written: one stylesheet takes the chat panel out
 * of the middle panel's flow and pads the middle panel by the column's width. The game's divider writes the
 * middle and inventory widths as shares of the content panel, so that panel keeps the width it has without
 * the column, and only the page in the middle gives up room.
 *
 * The stylesheet hangs off one class on <html> and uses no `:has()`: Firefox re-checks a `:has()` on the game
 * panel at every insertion or removal below it, which made busy pages several times slower. The script decides
 * instead: the class is set while all of the game's pieces are there, so a renamed class changes nothing, and
 * while chat is not collapsed, which hands a collapsed chat back to the game's own strip under the page, tabs,
 * badges and expand button.
 *
 * The class is also only set while the window has room for every column; the game's own layout applies
 * below that. In the column, stamps are shortened (chat-short-times.js). The width is kept per device with
 * the other panel sizes, and clamped by CSS, so a smaller window never overwrites it.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import { allGeometry, clearSize, saveGeometry } from '../../utils/panel-geometry.js';
import { ChatShortTimes, shortTimesCss } from './chat-short-times.js';

const SETTING = 'chat_leftColumn';
const SIDE_SETTING = 'chat_columnSide';
const SIDES = ['left', 'between', 'right'];
const STYLE_ID = 'toolasha-chat-left-column';
const ROOT_CLASS = 'toolasha-chat-left';
/** Says where the column stands, beside {@link ROOT_CLASS} which says it is on */
const SIDE_CLASS = 'toolasha-chat-side-';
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
const INVENTORY = '[class*="GamePage_characterManagementPanel"]';
/** A channel's message list, the node that scrolls (chat-history-extender.js keeps it at the bottom too) */
const HISTORY = '[class*="ChatHistory_chatHistory"]';
const MESSAGE = '[class*="ChatMessage_chatMessage"]';

const GAME = '[class*="GamePage_gamePanel"]';
const MAIN = '[class*="GamePage_mainPanel"]';
const COLLAPSED = '[class*="GamePage_chatCollapsed"]';
/** Any of these appearing can change whether the layout applies */
const PIECES = [
    'GamePage_gamePanel',
    'GamePage_navPanel',
    'GamePage_contentPanel',
    'GamePage_middlePanel',
    'GamePage_mainPanel',
];

/** Every rule starts here: {@link ROOT_CLASS} is only set while the game's pieces are all in place */
const SCOPE = `html.${ROOT_CLASS} ${GAME}`;
const COLUMN = `${SCOPE} > ${CONTENT} > ${MIDDLE} > ${CHAT}`;
const sideScope = (side) => `html.${ROOT_CLASS}.${SIDE_CLASS}${side} ${GAME}`;
const LEFT = sideScope('left');
const BETWEEN = sideScope('between');
const RIGHT = sideScope('right');
const sideColumn = (scope) => `${scope} > ${CONTENT} > ${MIDDLE} > ${CHAT}`;
/** The column and its gap: what the page in the middle gives up */
const TAKE = 'var(--toolasha-chat-left-take)';

const CSS = `
.${HANDLE_CLASS} { display: none; }
${SCOPE} {
    --toolasha-chat-left-now: clamp(${MIN_REM}rem, var(${WIDTH_VAR}, ${DEFAULT_REM}rem), calc(100vw - ${RESERVED_REM}rem));
    --toolasha-chat-left-take: calc(var(--toolasha-chat-left-now) + var(--spacing-xs, 0.375rem));
}
${SCOPE} > ${CONTENT} > ${MIDDLE} > [class*="gutter-vertical"] { display: none !important; }
${SCOPE} > ${CONTENT} > ${MIDDLE} > ${MAIN} { height: 100% !important; }
/* The page's own minimum stays, on top of the room the column takes from it */
${SCOPE} > ${CONTENT} > ${MIDDLE} { box-sizing: border-box !important; min-width: calc(28.125rem + ${TAKE}) !important; }
${COLUMN} {
    position: absolute !important; top: 0; bottom: 0;
    width: var(--toolasha-chat-left-now) !important; height: auto !important; min-height: 0 !important;
    box-sizing: border-box; overflow: hidden !important;
}
/* Left of the menu: the content panel is pulled back under the menu, which is drawn above it */
${LEFT} > ${NAV} { margin-left: ${TAKE} !important; position: relative; z-index: 1; }
${LEFT} > ${CONTENT} { margin-left: calc(-1 * ${TAKE}) !important; }
${LEFT} > ${CONTENT} > ${MIDDLE} { padding-left: ${TAKE} !important; }
${sideColumn(LEFT)} { left: 0; padding-right: 6px; }
/* Between the page and the inventory: the column stands in the middle panel's own padding */
${BETWEEN} > ${CONTENT} > ${MIDDLE} { position: relative; padding-right: ${TAKE} !important; }
${sideColumn(BETWEEN)} { right: 0; padding-left: 6px; }
/* Right of the inventory: the middle panel is not positioned, so the column lands in the game panel. The
   inventory moves left over the padding, and the two margins cancel, so the shares hold */
${RIGHT} > ${CONTENT} > ${MIDDLE} { padding-right: ${TAKE} !important; margin-right: calc(-1 * ${TAKE}) !important; }
${RIGHT} > ${CONTENT} > ${INVENTORY} { margin-right: ${TAKE} !important; }
${sideColumn(RIGHT)} { right: 0; padding-left: 6px; }
${COLUMN} > .${HANDLE_CLASS} {
    display: block; position: absolute; top: 0; bottom: 0; width: 6px; z-index: 2;
    cursor: col-resize; touch-action: none; background: var(--color-midnight-500, #20243a);
}
${sideColumn(LEFT)} > .${HANDLE_CLASS} { right: 0; }
${sideColumn(BETWEEN)} > .${HANDLE_CLASS},
${sideColumn(RIGHT)} > .${HANDLE_CLASS} { left: 0; }
${COLUMN} > .${HANDLE_CLASS}:hover,
${COLUMN} > .${HANDLE_CLASS}:focus-visible { background: var(--color-midnight-100, #565c8f); }
@media (pointer: coarse) {
    ${sideColumn(LEFT)} { padding-right: 14px; }
    ${sideColumn(BETWEEN)},
    ${sideColumn(RIGHT)} { padding-left: 14px; }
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

const childOf = (parent, selector) => Array.from(parent?.children ?? []).find((child) => child.matches(selector));

/**
 * The game's pieces the layout moves. Children are walked, so nothing deeper is read.
 * @param {string} side - Right of the inventory also needs the inventory, which that side moves
 * @returns {{middle: Element|null, open: boolean}} The middle panel, and whether every piece is there with chat open
 */
function findPieces(side) {
    const game = document.querySelector(GAME);
    const content = childOf(game, CONTENT);
    const middle = childOf(content, MIDDLE) ?? null;
    const open = Boolean(
        childOf(game, NAV) &&
        childOf(middle, MAIN) &&
        childOf(middle, CHAT) &&
        !middle.matches(COLLAPSED) &&
        (side !== 'right' || childOf(content, INVENTORY))
    );
    return { middle, open };
}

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
        this.side = 'left';
        /** Whether the window had room at the last resize, so a change in the game reads no styles */
        this.fits = false;
        /** @type {Element|null} The middle panel whose class is watched for a collapse */
        this.middle = null;
        this.middleObserver = null;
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
        this.onSideChange = () => this.changeSide();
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
        config.onSettingChange(SIDE_SETTING, this.onSideChange);
        this.keepBottom(() => {
            addStyles(CSS, STYLE_ID);
            this.writeWidth();
            this.writeSide();
            this.fits = columnFits(window.innerWidth, rootFontPx());
            this.applyLayout();
        });
        this.unregister = [
            // Both run inside a mutation callback, so the layout switches before the next paint
            domObserver.onClass('ChatLeftColumnLayout', PIECES, () => this.sync()),
            // Its own handler: a redrawn panel around the chat panel reports that nested panel here
            domObserver.onClass('ChatLeftColumn', 'GamePage_chatPanel', (panel) => {
                this.sync();
                this.attach(panel);
            }),
            domObserver.onReady('ChatLeftColumnCatchUp', () => {
                this.sync();
                this.attach(document.querySelector(CHAT));
            }),
            // Another character's side arrives with no change callback
            config.onSettingsLoaded(this.onSideChange),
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

    /** Watch the middle panel's class, which says whether chat is collapsed. The game draws a new panel at times */
    watch(middle) {
        if (middle === this.middle) return;
        this.middleObserver?.disconnect();
        this.middleObserver = null;
        this.middle = middle;
        if (!middle) return;
        this.middleObserver = new MutationObserver(() => this.sync());
        this.middleObserver.observe(middle, { attributes: true, attributeFilter: ['class'] });
    }

    /** Set or clear the root class. Only the root: nothing React owns is marked */
    applyLayout() {
        const { middle, open } = findPieces(this.side);
        this.watch(middle);
        document.documentElement.classList.toggle(ROOT_CLASS, this.fits && open);
    }

    /** The game changed: switch only when the answer differs, holding the newest message in view */
    sync() {
        if (!this.initialized) return;
        const { middle, open } = findPieces(this.side);
        this.watch(middle);
        if (document.documentElement.classList.contains(ROOT_CLASS) !== (this.fits && open)) {
            this.keepBottom(() => this.applyLayout());
        }
    }

    /** The window changed: switch the layout on or off, and hold the newest message where it was in view */
    refresh() {
        this.fits = columnFits(window.innerWidth, rootFontPx());
        this.applyLayout();
        this.describeHandle();
        for (const channel of document.querySelectorAll(HISTORY)) {
            if (this.pinned.get(channel) !== false) channel.scrollTop = channel.scrollHeight;
        }
    }

    /** Mark the root with the chosen side; anything unknown means left */
    writeSide() {
        const chosen = config.getSettingValue(SIDE_SETTING, 'left');
        this.side = SIDES.includes(chosen) ? chosen : 'left';
        for (const side of SIDES) document.documentElement.classList.toggle(SIDE_CLASS + side, side === this.side);
    }

    /** The player picked another side: applies at once */
    changeSide() {
        this.endDrag();
        this.keepBottom(() => {
            this.writeSide();
            this.applyLayout();
        });
        this.describeHandle();
    }

    /** Which way the pointer or an arrow key widens the column: away from its inner edge */
    direction() {
        return this.side === 'left' ? 1 : -1;
    }

    /**
     * Rewrapped lines move the bottom, so channels that showed it are put back there after a change.
     * @param {() => void} change - What alters the chat's width
     */
    keepBottom(change) {
        // A hidden list reads as at the bottom, so a reader known to be scrolled up is left out by name
        const atBottom = Array.from(document.querySelectorAll(HISTORY)).filter(
            (channel) => this.pinned.get(channel) !== false && isAtBottom(channel)
        );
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
        this.setWidth(this.drag.startWidth + delta * this.direction());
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
        const step = (event.shiftKey ? KEY_STEP_PX * 4 : KEY_STEP_PX) * this.direction();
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
        this.watch(null);
        window.removeEventListener('resize', this.onWindowResize);
        document.removeEventListener('scroll', this.onScroll, true);
        config.offSettingChange(SIDE_SETTING, this.onSideChange);
        this.handle?.remove();
        this.handle = null;
        this.keepBottom(() => {
            document.documentElement.classList.remove(ROOT_CLASS, ...SIDES.map((side) => SIDE_CLASS + side));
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
