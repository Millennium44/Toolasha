/**
 * Where the two cards beside a player's profile window sit, and the watcher that keeps them there.
 *
 * `placeProfileCards` is the whole rule and reads no DOM. `followProfileWindow` measures, calls it and
 * applies the answer whenever the window, a card or the screen changes size or the window moves.
 *
 * A card goes to its layout's place first, then below the window, above it, and last pinned to the edge of
 * the screen where it covers least, the window's close button and tabs counting far more than the rest.
 *
 * An abilities card the player expanded that does not fit there goes beside the window, or where there is no
 * side room, wherever it shows the most without covering that close button and those tabs.
 */

export const CARD_LAYOUTS = { BELOW: 'below', SIDES: 'sides', LEFT: 'left' };

const GAP = 8;
const MARGIN = 10;
/**
 * The least height a place must offer to count as room. A fixed figure, not the card's height of the moment:
 * which place a card takes must not change when it is opened.
 */
const MIN_HEIGHT = 120;
/** What a card gets when it has to cover part of the window */
const PINNED_HEIGHT = 200;
/** The window's close button, name and tabs: the strip a card must not cover */
const TOP_STRIP = 120;
/** A dragged card keeps at least its title row on screen */
const TITLE_KEEP = 40;

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

function overlap(a, b) {
    const width = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
    const height = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
    return width > 0 && height > 0 ? width * height : 0;
}

/** The rect a spot takes up on screen */
const boxOf = (spot, card) => ({
    left: spot.left,
    top: spot.top,
    width: spot.width,
    height: Math.min(card.height, spot.maxHeight),
});

/** Beside the window: tops aligned, or under `under` (the card already in that column) */
function beside(side, card, win, viewport, obstacles, under) {
    const room = side === 'left' ? win.left - GAP - MARGIN : viewport.width - MARGIN - (win.left + win.width + GAP);
    if (room < Math.min(card.width, card.minWidth ?? card.width)) return null;
    const width = Math.min(card.width, room);
    const left = side === 'left' ? win.left - GAP - width : win.left + win.width + GAP;
    let top = under ? under.top + under.height + GAP : Math.max(MARGIN, win.top);
    if (viewport.height - MARGIN - top < MIN_HEIGHT) {
        if (under) return null;
        top = Math.max(MARGIN, viewport.height - MARGIN - MIN_HEIGHT);
    }
    const spot = { left, top, width, maxHeight: viewport.height - MARGIN - top };
    return obstacles.some((other) => overlap(boxOf(spot, card), other)) ? null : spot;
}

/** Centered under or over the window, past any card already there */
function stacked(direction, card, win, viewport, obstacles) {
    const width = Math.min(card.width, viewport.width - 2 * MARGIN);
    const left = clamp(win.left + win.width / 2 - width / 2, MARGIN, viewport.width - MARGIN - width);
    const inColumn = obstacles.filter((o) => o.left < left + width && o.left + o.width > left);
    if (direction === 'below') {
        let top = win.top + win.height + GAP;
        for (const o of inColumn) if (o.top + o.height + GAP > top) top = o.top + o.height + GAP;
        const maxHeight = viewport.height - MARGIN - top;
        return maxHeight >= MIN_HEIGHT ? { left, top, width, maxHeight } : null;
    }
    let bottom = win.top - GAP;
    for (const o of inColumn) if (o.top < bottom) bottom = o.top - GAP;
    const maxHeight = bottom - MARGIN;
    if (maxHeight < MIN_HEIGHT) return null;
    return { left, top: bottom - Math.min(card.height, maxHeight), width, maxHeight };
}

/** Nothing fits clear of the window: the screen edge that covers least of it */
function pinned(card, win, viewport, obstacles) {
    const width = Math.min(card.width, viewport.width - 2 * MARGIN);
    const lefts = [(viewport.width - width) / 2, MARGIN, viewport.width - MARGIN - width];
    const strip = { left: win.left, top: win.top, width: win.width, height: Math.min(TOP_STRIP, win.height) };
    const room = (free) => Math.min(Math.max(free, PINNED_HEIGHT), viewport.height - 2 * MARGIN);
    const spots = [];
    // Against the bottom or top of the screen, or stacked against a card already there. Each is weighed at
    // the full height it offers (`from`), so opening the card does not send it elsewhere
    for (const bottom of [viewport.height - MARGIN, ...obstacles.map((o) => o.top - GAP)]) {
        const maxHeight = room(bottom - (win.top + win.height + GAP));
        const from = bottom - maxHeight;
        if (from >= MARGIN) spots.push({ from, top: bottom - Math.min(card.height, maxHeight), maxHeight });
    }
    for (const top of [MARGIN, ...obstacles.map((o) => o.top + o.height + GAP)]) {
        const maxHeight = Math.min(room(win.top - GAP - top), viewport.height - MARGIN - top);
        if (maxHeight >= MIN_HEIGHT) spots.push({ from: top, top, maxHeight });
    }
    let best = null;
    for (const { from, top, maxHeight } of spots) {
        for (const left of lefts) {
            const box = { left, top: from, width, height: maxHeight };
            const cost =
                overlap(box, strip) * 1000 +
                overlap(box, win) +
                obstacles.reduce((sum, other) => sum + overlap(box, other) * 10, 0);
            if (!best || cost < best.cost) best = { spot: { left, top, width, maxHeight }, cost };
        }
    }
    return best.spot;
}

/**
 * Where an expanded card shows more of itself than `spot` does: beside the window, else above it or over
 * its body under the title and tabs. A spot it already fits in is kept.
 */
function roomier(spot, card, win, viewport, obstacles) {
    if (card.height <= spot.maxHeight) return spot;
    for (const side of ['right', 'left']) {
        const found = beside(side, card, win, viewport, obstacles);
        if (found && found.maxHeight > spot.maxHeight) return found;
    }
    // Over the score card too, if it comes to that: Collapse gives it back
    const shown = (other) => (other ? Math.min(card.height, other.maxHeight) : 0);
    const under = Math.max(MARGIN, win.top + Math.min(TOP_STRIP, win.height));
    const room = viewport.height - MARGIN - under;
    const width = Math.min(card.width, viewport.width - 2 * MARGIN);
    const over = room >= MIN_HEIGHT && {
        left: clamp(win.left + win.width / 2 - width / 2, MARGIN, viewport.width - MARGIN - width),
        top: viewport.height - MARGIN - Math.min(card.height, room),
        width,
        maxHeight: Math.min(card.height, room),
    };
    return [stacked('above', card, win, viewport, []), over].reduce(
        (best, other) => (shown(other) > shown(best) ? other : best),
        spot
    );
}

/** A card the player dragged: its remembered distance from the window, kept on screen */
function dragged(card, win, viewport) {
    const width = Math.min(card.width, viewport.width);
    const left = clamp(win.left + card.offset.dx, 0, viewport.width - width);
    const top = clamp(win.top + card.offset.dy, 0, viewport.height - TITLE_KEEP);
    return { left, top, width, maxHeight: Math.max(viewport.height - MARGIN - top, MIN_HEIGHT) };
}

/**
 * @typedef {Object} CardBox
 * @property {number} width
 * @property {number} height - What it wants with no screen limit
 * @property {number} [minWidth] - How narrow it may be made to fit beside the window
 * @property {{dx: number, dy: number}} [offset] - Set when the player dragged or resized it
 * @property {boolean} [sized] - Has a size the player chose: Expand does not move it
 * @property {boolean} [expanded] - The player asked to see all of it (abilities card)
 * @property {{left: number, top: number, width: number, height: number}} [fixed] - In the player's hand:
 *   not moved, only avoided
 */

/**
 * @param {Object} options
 * @param {{left: number, top: number, width: number, height: number}} options.window - The profile window
 * @param {{width: number, height: number}} options.viewport
 * @param {string} options.layout - One of CARD_LAYOUTS
 * @param {CardBox} [options.score]
 * @param {CardBox} [options.abilities]
 * @returns {{score?: Object, abilities?: Object}|null} `{left, top, width, maxHeight}` per card, or null
 *   while the window has no box to place against
 */
export function placeProfileCards({ window: win, viewport, layout, score, abilities }) {
    if (!(win?.width > 0) || !(win.height > 0)) return null;
    const result = {};
    const obstacles = [];
    for (const card of [score, abilities]) if (card?.fixed) obstacles.push(card.fixed);

    const fallbacks = (card) =>
        stacked('below', card, win, viewport, obstacles) ||
        stacked('above', card, win, viewport, obstacles) ||
        pinned(card, win, viewport, obstacles);

    // The card placed first may be tall enough to leave none of its column to the other: share it
    const leaveRoom = (spot) => {
        if (!abilities || abilities.offset || abilities.fixed) return;
        const left = spot.maxHeight - GAP - MIN_HEIGHT;
        if (left >= MIN_HEIGHT) spot.maxHeight = left;
    };

    let column = null;
    if (score && !score.fixed) {
        let spot;
        if (score.offset) spot = dragged(score, win, viewport);
        else {
            spot = beside('left', score, win, viewport, obstacles);
            if (spot) {
                if (layout === CARD_LAYOUTS.LEFT) leaveRoom(spot);
                column = boxOf(spot, score);
            } else {
                spot = fallbacks(score);
                if (spot.top >= win.top + win.height) leaveRoom(spot);
            }
        }
        result.score = spot;
        obstacles.push(boxOf(spot, score));
    }

    if (abilities && !abilities.fixed) {
        let spot = null;
        if (abilities.offset) spot = dragged(abilities, win, viewport);
        else if (layout === CARD_LAYOUTS.SIDES) spot = beside('right', abilities, win, viewport, obstacles);
        else if (layout === CARD_LAYOUTS.LEFT) spot = beside('left', abilities, win, viewport, obstacles, column);
        spot = spot || fallbacks(abilities);
        const movable = abilities.expanded && !abilities.offset && !abilities.sized;
        result.abilities = movable ? roomier(spot, abilities, win, viewport, obstacles) : spot;
    }
    return result;
}

/** Put back the cap a card had before the last placement, unless something else has written it since */
function liftCaps(el) {
    for (const [property, { applied, base }] of Object.entries(el._placed || {})) {
        if (el.style[property] === applied) el.style[property] = base;
    }
    el._placed = {};
}

function cap(el, property, pixels) {
    const base = el.style[property];
    el.style[property] = `${Math.max(0, pixels)}px`;
    el._placed[property] = { applied: el.style[property], base };
}

/** Borders and padding, which a max size does not include unless the card is border-box */
function frame(el, sides) {
    const style = getComputedStyle(el);
    if (style.boxSizing === 'border-box') return 0;
    return sides.reduce((sum, side) => sum + (parseFloat(style[side]) || 0), 0);
}

/**
 * Keep the cards placed against the profile window until none of them is left on screen.
 *
 * @param {Object} options
 * @param {Element} options.windowEl - The profile window
 * @param {function(): string} options.getLayout
 * @param {function(): {score: Object|null, abilities: Object|null}} options.getCards - Each
 *   `{el, scroller, ownScroll}`: the element that scrolls inside a limited card, and whether it always does
 * @returns {{update: function(): void, dispose: function(): void, windowEl: Element}}
 */
export function followProfileWindow({ windowEl, getLayout, getCards }) {
    let frameRequest = null;
    let disposed = false;
    const watched = new Set();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedule()) : null;
    observer?.observe(windowEl);

    function schedule() {
        if (disposed || frameRequest !== null) return;
        frameRequest = requestAnimationFrame(() => {
            frameRequest = null;
            update();
        });
    }

    // A press on a title row or grip holds the card where the pointer takes it until release
    function onPress(event) {
        const card = event.currentTarget;
        if (!event.target.closest?.('.toolasha-resize-grip, [data-card-handle]')) return;
        card._held = true;
        const release = () => {
            card._held = false;
            document.removeEventListener('pointerup', release);
            document.removeEventListener('pointercancel', release);
            schedule();
        };
        document.addEventListener('pointerup', release);
        document.addEventListener('pointercancel', release);
    }

    function measure({ el, scroller }) {
        if (el._held) {
            const rect = el.getBoundingClientRect();
            return { width: rect.width, height: rect.height, fixed: rect };
        }
        const scrolled = scroller?.scrollTop || 0;
        liftCaps(el);
        // A fixed box shrinks to what is right of its left edge: measure it from the screen's
        el.style.left = '0px';
        el.style.top = '0px';
        const minWidth = (parseFloat(getComputedStyle(el).minWidth) || 0) + frame(el, FRAME_WIDTH);
        return {
            width: el.offsetWidth || minWidth,
            height: el.offsetHeight || MIN_HEIGHT,
            // A dragged size is the player's: it is not narrowed to squeeze in
            minWidth: el.style.width ? undefined : minWidth,
            offset: el._offset,
            sized: Boolean(el.style.width || el.style.height),
            expanded: el._expanded,
            scrolled,
        };
    }

    function apply({ el, scroller, ownScroll }, box, spot) {
        if (!spot) return;
        el.style.left = `${spot.left}px`;
        el.style.top = `${spot.top}px`;
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        if (spot.width < box.width) cap(el, 'maxWidth', spot.width - frame(el, FRAME_WIDTH));
        const capped = box.height > spot.maxHeight;
        // An expanded card moved somewhere narrower than it was measured wraps taller: always limit it
        if (capped || el._expanded) cap(el, 'maxHeight', spot.maxHeight - frame(el, FRAME_HEIGHT));
        if (scroller) {
            // Visible until needed, so the score card's dropdowns can reach past it
            if (!ownScroll) scroller.style.overflowY = capped || el.style.height ? 'auto' : '';
            scroller.scrollTop = box.scrolled;
        }
        el.style.visibility = '';
    }

    function update() {
        if (disposed) return;
        const cards = getCards();
        const present = Object.entries(cards).filter(([, card]) => card?.el.isConnected);
        if (!present.length) return dispose();
        for (const [, { el }] of present) {
            if (watched.has(el)) continue;
            watched.add(el);
            observer?.observe(el);
            el.addEventListener('pointerdown', onPress, true);
        }
        const rect = windowEl.getBoundingClientRect();
        // Not laid out: leave the cards as they are, the size observer calls again when it is
        if (!windowEl.isConnected || !(rect.width > 0) || !(rect.height > 0)) return;

        const boxes = Object.fromEntries(present.map(([name, card]) => [name, measure(card)]));
        const spots = placeProfileCards({
            window: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
            viewport: { width: window.innerWidth, height: window.innerHeight },
            layout: getLayout(),
            ...boxes,
        });
        for (const [name, card] of present) apply(card, boxes[name], spots[name]);
    }

    // A tall window on a short screen scrolls inside its backdrop: it moves without changing size
    function onScroll(event) {
        if (event.target.contains?.(windowEl)) schedule();
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        if (frameRequest !== null) cancelAnimationFrame(frameRequest);
        observer?.disconnect();
        for (const el of watched) el.removeEventListener('pointerdown', onPress, true);
        watched.clear();
        window.removeEventListener('resize', schedule);
        document.removeEventListener('scroll', onScroll, true);
    }

    window.addEventListener('resize', schedule);
    document.addEventListener('scroll', onScroll, true);

    return { update, dispose, windowEl, isDisposed: () => disposed };
}

const FRAME_WIDTH = ['borderLeftWidth', 'borderRightWidth', 'paddingLeft', 'paddingRight'];
const FRAME_HEIGHT = ['borderTopWidth', 'borderBottomWidth', 'paddingTop', 'paddingBottom'];
