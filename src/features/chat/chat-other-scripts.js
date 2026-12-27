/**
 * The names another userscript puts into the game's chat, in one place.
 *
 * TrialMaxxing 5.0.0 adds its own "Guild Network" tab (a clone of the game's Guild tab, attributes of ours
 * included) with its own `ChatHistory_chatHistory` list in the game's panel container, and puts buttons before
 * the sender names and a short date-less stamp on the timestamps of the game's lines. Everything here that reads
 * the chat has to tell those from the game's: otherwise there are two chat lists and two selected tabs, so no
 * history is saved at all, and a tab could be mistaken for another. Nothing here matches without that script.
 */

/** Its tab button. It stays in the strip after the game's Guild tab, and says `aria-selected` while open. */
export const OTHER_TAB_CLASS = 'tm-gn-tab';

/** Its panel, mounted whether or not its tab is open. */
const OTHER_PANEL_SELECTOR = '.tm-gn-panel';

/** The buttons it inserts before a sender's name. They hold no text. */
export const OTHER_LINE_BUTTONS_SELECTOR = '.tm-gm-chat-btns';

/** Its short stamp, on a game timestamp; it sets the element's `title` to the full one at the same time. */
const OTHER_STAMP_ATTRIBUTE = 'data-tm-time';

/**
 * Whether a tab button is the other script's.
 * @param {Element} button
 * @returns {boolean}
 */
export function isOtherTab(button) {
    return Boolean(button?.classList?.contains(OTHER_TAB_CLASS));
}

/**
 * The game's own tab buttons in a chat tab strip.
 * @param {Element} strip
 * @returns {Element[]}
 */
export function gameTabButtons(strip) {
    return [...strip.querySelectorAll('button[role="tab"]')].filter((button) => !isOtherTab(button));
}

/**
 * Whether the other script's tab is the one on screen. The game's own tab stays `aria-selected` underneath,
 * with its list hidden.
 * @returns {boolean}
 */
export function isOtherTabOpen() {
    // Asked per line of a backlog: a class collection, not a selector walk of the whole page
    return document.getElementsByClassName(OTHER_TAB_CLASS)[0]?.getAttribute('aria-selected') === 'true';
}

/**
 * Whether an element is inside the other script's chat panel.
 * @param {Element} element
 * @returns {boolean}
 */
export function isInOtherPanel(element) {
    return Boolean(element?.closest?.(OTHER_PANEL_SELECTOR));
}

/**
 * Take what the other script added out of a chat line (a copy or a parsed record, never a live node).
 * @param {Element} line
 */
export function stripOtherAdditions(line) {
    line.querySelectorAll(OTHER_LINE_BUTTONS_SELECTOR).forEach((node) => node.remove());
    for (const stamp of line.querySelectorAll(`[${OTHER_STAMP_ATTRIBUTE}]`)) {
        stamp.removeAttribute(OTHER_STAMP_ATTRIBUTE);
        stamp.removeAttribute('title');
    }
}
