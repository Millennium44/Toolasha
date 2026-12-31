/**
 * Keeps the game's action window and the walk's bar apart.
 *
 * The bar stands above every panel, and the game's action window takes nearly the whole height, so the bar would
 * cover its title or its Queue and Start buttons. While both are on the page the window is shortened by the height
 * the bar takes, on the bar's side. A game dialog of any other kind goes over the bar. A class and one property on the window do it,
 * so it works with Action Panel Layout on or off, and both come off when the window or the bar goes.
 */

import { addStyles, removeStyles } from '../../utils/dom.js';

const STYLE_ID = 'mwi-walk-window-clearance';
const PANEL = '[class*="SkillActionDetail_skillActionDetail"]';
const MODAL = '[class*="Modal_modal__"]';
/** The bar Draggable Modals moves a window by */
const DRAG_BAR = '.mwi-drag-bar';
const RESERVE = '--mwi-walk-reserve';
const CLASSES = ['mwi-walk-clear-top', 'mwi-walk-clear-bottom', 'mwi-walk-clear-panel', 'mwi-walk-clear-still'];
const DRAG_X = '--mwi-walk-drag-x';
/** How often the window is looked for: it comes and goes without telling the bar */
const LOOK_MS = 300;
/** The most of the screen the bar may take from the window before a dragged bar is put back where it opens */
const MAX_SHARE = 0.35;
/** How far a press on the grip may move the bar and still be a click */
const CLICK_SLOP = 4;
/** What Draggable Modals keeps on screen of a dragged window: a strip of its width, and its drag bar */
const MIN_VISIBLE_WIDTH = 60;
const DRAG_BAR_HEIGHT = 30;
/** Under the game's dialogs */
const BEHIND_DIALOG_Z = '150';
const OFFSET = /translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)/;

const CAP = `var(--toolasha-visual-viewport-height, 100vh) - var(${RESERVE})`;
const CSS = `
    .mwi-walk-clear-top { margin-top: var(${RESERVE}) !important; }
    .mwi-walk-clear-bottom { margin-bottom: var(${RESERVE}) !important; }
    .mwi-walk-clear-top, .mwi-walk-clear-bottom { max-height: calc(${CAP} - 16px) !important; }
    .mwi-walk-clear-top [class*="Modal_modalContent"], .mwi-walk-clear-bottom [class*="Modal_modalContent"] {
        box-sizing: border-box;
        min-height: 0;
        max-height: calc(${CAP} - 18px) !important;
    }
    .mwi-walk-clear-still { transform: translate(var(${DRAG_X}), 0px) !important; }
    .mwi-walk-clear-panel ${PANEL} { max-height: calc(${CAP} - 88px) !important; }
`;

/**
 * What the bar takes from the window.
 * @param {number} height - Viewport height
 * @param {{top: number, bottom: number, left: number, right: number}} bar - The walk bar
 * @param {{left: number, right: number}} modal - The game's window
 * @param {number} [visible] - Height the phone's keyboard leaves; a bar wholly under it takes nothing
 * @returns {{side: 'top'|'bottom'|null, reserve: number, tooMuch: boolean}} `side` null when the bar is beside the
 *   window; `tooMuch` when what is left for the window would be too little
 */
export function planClearance(height, bar, modal, visible = height) {
    if (bar.right <= modal.left || bar.left >= modal.right) return { side: null, reserve: 0, tooMuch: false };
    const side = (bar.top + bar.bottom) / 2 < height / 2 ? 'top' : 'bottom';
    const covered = side === 'bottom' && bar.top >= visible;
    const reserve = covered ? 0 : Math.max(0, Math.ceil(side === 'top' ? bar.bottom : height - bar.top));
    return { side, reserve, tooMuch: reserve > height * MAX_SHARE };
}

/**
 * Keep the action window clear of a bar until released. Releasing gives the window its full size back and leaves
 * the bar where and as it was found.
 * @param {HTMLElement} bar - The walk bar
 * @param {{dock?: Function}} [options] - `dock` puts a dragged bar back at its opening spot, without saving it
 * @returns {{update: Function, release: Function, refusesSpot: Function}}
 */
export function keepWindowClear(bar, { dock = null } = {}) {
    const walkZ = bar.style.zIndex;
    let held = null;
    /** A window offset moved to keep it on screen beside the bar: the player's own, and what it was moved to */
    let nudged = null;
    /** The pointer holding the bar or a window's drag bar; nothing is looked at or moved while it is down */
    let pressed = null;
    let resume = null;
    let windowDragged = false;
    let released = false;
    /** Where the player had the bar before it was docked, and where it was docked to */
    let docked = null;

    // A drag made with the bar there was clamped against a smaller window standing farther from the bar's edge: at
    // full size the same offset can put its drag bar off screen
    const keepReachable = (modal) => {
        const offset = modal.style.transform.match(OFFSET);
        if (!offset || !modal.isConnected) return;
        const [dx, dy] = [Number(offset[1]), Number(offset[2])];
        const rect = modal.getBoundingClientRect();
        const [left, top] = [rect.left - dx, rect.top - dy];
        const within = (value, least, most) => Math.min(Math.max(value, least), most);
        const x = within(left + dx, MIN_VISIBLE_WIDTH - rect.width, window.innerWidth - MIN_VISIBLE_WIDTH) - left;
        const y = within(top + dy, 0, window.innerHeight - DRAG_BAR_HEIGHT) - top;
        if (x !== dx || y !== dy) modal.style.transform = `translate(${x}px, ${y}px)`;
    };

    const restoreOffset = (modal) => {
        if (nudged && modal.style.transform === nudged.to) modal.style.transform = nudged.from;
        nudged = null;
    };

    const clear = () => {
        if (!held) return;
        const modal = held;
        restoreOffset(modal);
        const shortened = CLASSES.some((name) => modal.classList.contains(name));
        modal.classList.remove(...CLASSES);
        modal.style.removeProperty(RESERVE);
        modal.style.removeProperty(DRAG_X);
        held = null;
        if (shortened) keepReachable(modal);
    };

    // A click on the grip that shook the pointer leaves the bar where it was docked
    const atDock = () =>
        ['left', 'top'].every(
            (edge) => Math.abs(parseFloat(bar.style[edge]) - parseFloat(docked.to[edge])) < CLICK_SLOP
        );

    const undock = () => {
        // A bar dragged since stays where the player put it
        if (docked && atDock()) Object.assign(bar.style, docked.from);
        docked = null;
    };

    const findWindow = () => {
        for (const panel of document.querySelectorAll(PANEL)) {
            const modal = panel.closest(MODAL);
            if (modal) return modal;
        }
        return null;
    };

    const update = () => {
        if (released || pressed !== null) return;
        // A bar moved since it was docked is where the player wants it
        if (docked && !atDock()) docked = null;
        const modal = findWindow();
        if (held && held !== modal) clear();
        // A game dialog that is no action window (a buy, a confirmation) is not to be covered
        bar.style.zIndex = !modal && document.querySelector(MODAL) ? BEHIND_DIALOG_Z : walkZ;
        if (!modal) {
            undock();
            return;
        }
        restoreOffset(modal);
        const look = () =>
            planClearance(
                window.innerHeight,
                bar.getBoundingClientRect(),
                modal.getBoundingClientRect(),
                window.visualViewport?.height ?? window.innerHeight
            );
        let plan = look();
        if (plan.tooMuch && dock) {
            const from = { left: bar.style.left, top: bar.style.top };
            dock();
            docked = { from: docked?.from || from, to: { left: bar.style.left, top: bar.style.top } };
            plan = look();
        }
        held = modal;
        if (!plan.side || !plan.reserve) {
            clear();
            return;
        }
        if (modal.style.getPropertyValue(RESERVE) !== `${plan.reserve}px`) {
            modal.style.setProperty(RESERVE, `${plan.reserve}px`);
        }
        modal.classList.toggle('mwi-walk-clear-top', plan.side === 'top');
        modal.classList.toggle('mwi-walk-clear-bottom', plan.side === 'bottom');
        // Draggable Modals moves the window by a transform: one toward the bar is set aside while the bar is there
        const [, x, y] = modal.style.transform.match(/translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)/) || [];
        const toward = plan.side === 'top' ? Number(y) < 0 : Number(y) > 0;
        if (toward) modal.style.setProperty(DRAG_X, `${x}px`);
        modal.classList.toggle('mwi-walk-clear-still', toward);
        // With Action Panel Layout on the panel is the scroller and keeps Queue and Start at its foot
        modal.classList.toggle(
            'mwi-walk-clear-panel',
            Boolean(document.getElementById('toolasha-action-panel-layout'))
        );
        // The player's offset was taken against the full-size window: shortened, the same one can lose the drag bar
        if (!toward) {
            const from = modal.style.transform;
            keepReachable(modal);
            if (modal.style.transform !== from) nudged = { from, to: modal.style.transform };
        }
    };

    // Both run before the drag's own listeners (capture on the document). Draggable Modals reads the window's
    // transform back when its bar is pressed and let go, so the transform set aside here must be off by then
    const press = (event) => {
        if (event.button > 0) return;
        const dragBar = event.target.closest?.(DRAG_BAR);
        const grip = event.target.closest?.('[data-role="handle"]');
        if (!dragBar && !(grip && bar.contains(grip))) return;
        clearTimeout(resume);
        pressed = event.pointerId;
        windowDragged = Boolean(dragBar);
        dragBar?.closest(MODAL)?.classList.remove('mwi-walk-clear-still');
    };
    // The drop is saved by a later listener of the same event: docking first would save the docked spot
    const lift = (event) => {
        if (event.pointerId !== pressed) return;
        clearTimeout(resume);
        resume = setTimeout(() => {
            pressed = null;
            // Held to the full-size window's limits at once, so what is on screen holds without the bar too
            if (windowDragged) clear();
            update();
        }, 0);
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('pointerup', lift, true);
    document.addEventListener('pointercancel', lift, true);
    window.addEventListener('resize', update);
    addStyles(CSS, STYLE_ID);
    const timer = setInterval(update, LOOK_MS);

    return {
        update,
        /**
         * Whether where the bar is now is no spot to remember: put aside to, or dropped on the window so that it
         * is about to be
         */
        refusesSpot: () => {
            if (docked && atDock()) return true;
            const modal = dock && findWindow();
            if (!modal) return false;
            const rect = bar.getBoundingClientRect();
            return planClearance(window.innerHeight, rect, modal.getBoundingClientRect()).tooMuch;
        },
        release() {
            if (released) return;
            released = true;
            clearInterval(timer);
            clearTimeout(resume);
            document.removeEventListener('pointerdown', press, true);
            document.removeEventListener('pointerup', lift, true);
            document.removeEventListener('pointercancel', lift, true);
            window.removeEventListener('resize', update);
            clear();
            bar.style.zIndex = walkZ;
            undock();
            removeStyles(STYLE_ID);
        },
    };
}
