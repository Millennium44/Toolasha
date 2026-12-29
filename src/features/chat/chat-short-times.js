/**
 * Short chat stamps for the chat column (chat-left-column.js): "12:29 PM" instead of
 * "[12/29 12:29:03 PM]", with a day line where a new day starts.
 *
 * Attributes only. The stamp's text is read by chat history, translation and chat-24hr-timestamps.js, so
 * it never changes, and no node goes into the game's React-owned list: the column's stylesheet draws the
 * short time and the day line from these attributes, so nothing shows outside the column.
 */

import { chatStampToDate, leadingChatStampFields } from '../../utils/locale-date-order.js';

const TIME_ATTR = 'data-toolasha-chat-time';
/** The `title` we set, so ours can be told from anyone else's */
const TITLE_ATTR = 'data-toolasha-chat-title';
const DAY_ATTR = 'data-toolasha-chat-day';
/** Another script's short stamp (see chat-other-scripts.js); it brings its own `title` */
const OTHER_STAMP_ATTR = 'data-tm-time';
const SIZE_VAR = '--toolasha-chat-stamp-size';

const HISTORY = '[class*="ChatHistory_chatHistory"]';
const MESSAGE = '[class*="ChatMessage_chatMessage"]';
const STAMP = '[class*="ChatMessage_timestamp"]';

/** "[date? period? h:mm:ss period?]"; what is kept is the clock without seconds, mark and place as written */
const PERIOD = '[ap]\\.?\\s?m\\.?|上午|下午|午前|午後|오전|오후';
const STAMP_RE = new RegExp(
    `^\\s*\\[(?:[\\d./-]+\\s+)?((?:(?:${PERIOD})\\s*)?\\d{1,2}:\\d{2}):\\d{2}((?:\\s*(?:${PERIOD}))?)\\]\\s*$`,
    'i'
);

/** Rules for the column's stylesheet, each under `scope` */
export const shortTimesCss = (scope) => `
${scope} [${TIME_ATTR}] { font-size: 0 !important; min-width: 0 !important; }
${scope} [${TIME_ATTR}]::before {
    content: attr(${TIME_ATTR}); font-size: var(${SIZE_VAR}, 0.75rem); margin-right: 0.35em;
}
${scope} [${DAY_ATTR}]::before {
    content: attr(${DAY_ATTR}); display: block; width: 100%; text-align: center; font-size: 0.75rem;
    color: var(--color-neutral-400, #8a8fa8);
    background: linear-gradient(currentColor, currentColor) left center / 30% 1px no-repeat,
        linear-gradient(currentColor, currentColor) right center / 30% 1px no-repeat;
}
`;

/**
 * What a stamp's text shows as, and the day it names.
 * @param {string} text - The stamp's text
 * @returns {{short: string, full: string, day: Date|null}|null} Null for a stamp that cannot be read
 */
export function readStamp(text) {
    const match = text.match(STAMP_RE);
    if (!match) return null;
    const fields = leadingChatStampFields(text);
    return {
        short: `${match[1]}${match[2]}`,
        full: text.trim().slice(1, -1),
        day: fields && chatStampToDate(fields),
    };
}

/** Set or, for null, remove an attribute; true when that changed anything */
function write(element, name, value) {
    if (element.getAttribute(name) === value) return false;
    if (value === null) element.removeAttribute(name);
    else element.setAttribute(name, value);
    return true;
}

/** Take back a stamp's short time and our title */
function unmarkStamp(stamp) {
    const ours = stamp.getAttribute(TITLE_ATTR);
    let changed = write(stamp, TIME_ATTR, null);
    if (ours !== null) {
        // With the other script's stamp there, the title is theirs even when it reads the same
        if (!stamp.hasAttribute(OTHER_STAMP_ATTR) && stamp.getAttribute('title') === ours) {
            stamp.removeAttribute('title');
        }
        stamp.removeAttribute(TITLE_ATTR);
        changed = true;
    }
    return changed;
}

/**
 * Take everything this module put on an element and its descendants: a stored copy of a line, or the page.
 * @param {Element|Document} root
 */
export function stripShortTimes(root) {
    const selector = `[${TIME_ATTR}], [${TITLE_ATTR}], [${DAY_ATTR}]`;
    const marked = [...root.querySelectorAll(selector)];
    if (root.matches?.(selector)) marked.push(root);
    for (const element of marked) {
        unmarkStamp(element);
        element.removeAttribute(DAY_ATTR);
    }
}

let dayFormat = null;
const dayKey = (date) => `${date.getMonth()}-${date.getDate()}`;

function dayLabel(date) {
    dayFormat ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
    return dayFormat.format(date);
}

export class ChatShortTimes {
    /**
     * @param {(list: Element, change: () => boolean) => void} hold - Runs a change to a list's line heights
     */
    constructor(hold) {
        this.hold = hold;
        this.panel = null;
        this.observer = null;
        this.sized = false;
        /** @type {WeakMap<Element, {text: string, parsed: object|null}>} */
        this.read = new WeakMap();
    }

    /** Watch a chat panel; the game draws a new one on a redraw */
    observe(panel) {
        if (panel === this.panel) return;
        this.observer?.disconnect();
        this.panel = panel;
        this.observer = new MutationObserver((records) => this.changed(records));
        this.observer.observe(panel, {
            childList: true,
            subtree: true,
            characterData: true,
            attributeFilter: [OTHER_STAMP_ATTR],
        });
        this.update(panel.querySelectorAll(HISTORY));
    }

    /** One call per burst of the game's changes; only the lists that changed are read */
    changed(records) {
        const lists = new Set();
        for (const { target, addedNodes } of records) {
            const element = target.nodeType === 1 ? target : target.parentElement;
            const list = element?.closest(HISTORY);
            if (list) {
                lists.add(list);
                continue;
            }
            for (const node of addedNodes) {
                if (node.nodeType !== 1) continue;
                if (node.matches(HISTORY)) lists.add(node);
                node.querySelectorAll(HISTORY).forEach((inner) => lists.add(inner));
            }
        }
        this.update(lists);
    }

    update(lists) {
        for (const list of lists) {
            try {
                this.hold(list, () => this.apply(list));
            } catch (error) {
                console.error('[ChatShortTimes] Shortening the stamps failed:', error);
            }
        }
    }

    parse(stamp) {
        const text = stamp.textContent;
        let entry = this.read.get(stamp);
        if (entry?.text !== text) {
            entry = { text, parsed: readStamp(text) };
            this.read.set(stamp, entry);
        }
        return entry.parsed;
    }

    /** The short time is drawn at the stamp's own size, which its `font-size: 0` hides from the stylesheet */
    measure(stamp) {
        const size = parseFloat(getComputedStyle(stamp).fontSize);
        if (!(size > 0)) return;
        const root = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        document.documentElement.style.setProperty(SIZE_VAR, `${size / root}rem`);
        this.sized = true;
    }

    /**
     * Mark one list's lines. Lines arrive at both ends (restored history), so days are worked out over all.
     * @param {Element} list
     * @returns {boolean} True when anything changed
     */
    apply(list) {
        const stamps = list.querySelectorAll(STAMP);
        const otherScript = Array.from(stamps).some((stamp) => stamp.hasAttribute(OTHER_STAMP_ATTR));
        const today = dayKey(new Date());
        const days = new Map();
        let previous = null;
        let changed = false;

        for (const stamp of stamps) {
            const parsed = stamp.hasAttribute(OTHER_STAMP_ATTR) ? null : this.parse(stamp);
            if (!parsed) {
                changed = unmarkStamp(stamp) || changed;
                continue;
            }
            if (!this.sized && !stamp.hasAttribute(TIME_ATTR)) this.measure(stamp);
            changed = write(stamp, TIME_ATTR, parsed.short) || changed;
            const title = stamp.getAttribute('title');
            if (title === null || title === stamp.getAttribute(TITLE_ATTR)) {
                write(stamp, 'title', parsed.full);
                write(stamp, TITLE_ATTR, parsed.full);
            }

            if (otherScript || !parsed.day) continue;
            const key = dayKey(parsed.day);
            if (key === previous) continue;
            const line = stamp.closest(MESSAGE);
            if (line && !(previous === null && key === today)) days.set(line, dayLabel(parsed.day));
            previous = key;
        }

        for (const line of list.querySelectorAll(`[${DAY_ATTR}]`)) {
            if (!days.has(line)) changed = write(line, DAY_ATTR, null) || changed;
        }
        for (const [line, label] of days) changed = write(line, DAY_ATTR, label) || changed;
        return changed;
    }

    stop() {
        this.observer?.disconnect();
        this.observer = null;
        this.panel = null;
        this.sized = false;
        this.read = new WeakMap();
        document.documentElement.style.removeProperty(SIZE_VAR);
        stripShortTimes(document);
    }
}
