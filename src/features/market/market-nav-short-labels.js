/**
 * Market Nav Short Labels
 *
 * The game's marketplace nav row starts with "View All Items" and, on a single-level order book,
 * "View All Enhancement Levels" — together over 300px, which pushes the row (and everything
 * Toolasha and other scripts add to it) onto a second line. This shows them as "All Items" and
 * "All Levels" instead.
 *
 * Display only. The buttons' text nodes are React's and are never touched, so anything that
 * finds these buttons by their text, by position or by class still finds them. Each button gets
 * a `data-mwi-short` attribute holding the short label and a custom property with its own font
 * size; a stylesheet then sets the button's font size to 0 and draws the short label in an
 * `::after` at the saved size. Only the English labels are matched: a client in another
 * language keeps its own text.
 */

import config from '../../core/config.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { addStyles, removeStyles } from '../../utils/dom.js';

const NAV_CONTAINER_SEL = '[class*="MarketplacePanel_marketNavButtonContainer"]';

/** Short label for each English game label */
export const SHORT_LABELS = {
    'View All Items': 'All Items',
    'View All Enhancement Levels': 'All Levels',
};

export const SHORT_LABEL_ATTR = 'data-mwi-short';
const FONT_VAR = '--mwi-short-fs';
const TITLE_ATTR = 'data-mwi-short-title';
export const SHORT_LABELS_STYLE_ID = 'toolasha-market-nav-short-labels';

const SHORT_LABELS_CSS = `
    button[${SHORT_LABEL_ATTR}] {
        font-size: 0 !important;
    }
    button[${SHORT_LABEL_ATTR}]::after {
        content: attr(${SHORT_LABEL_ATTR});
        font-size: var(${FONT_VAR}, 14px);
    }
`;

class MarketNavShortLabels {
    constructor() {
        this.isInitialized = false;
        this.watcher = null;
        /** Watches the nav row's own text, since React rewrites a reused button's label in place */
        this.rowObserver = null;
        /** The nav rows the observer is on: the popout marketplace can sit over the full one, so two */
        this.watchedRows = [];
    }

    /**
     * Start watching the marketplace nav row.
     * @returns {void}
     */
    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_navShortLabels')) return;
        this.isInitialized = true;
        addStyles(SHORT_LABELS_CSS, SHORT_LABELS_STYLE_ID);
        this.watcher = createMutationWatcher(
            document.body,
            (mutations) => {
                if (mutationsTouchSelector(mutations, NAV_CONTAINER_SEL)) this._update();
            },
            { childList: true, subtree: true }
        );
        this._update();
    }

    /**
     * Mark every game button in the nav row whose label has a short form, and unmark any whose
     * text no longer matches (React reuses a button node when the view changes).
     * @returns {void}
     */
    _update() {
        if (!this.isInitialized) return;
        const containers = document.querySelectorAll(NAV_CONTAINER_SEL);
        this._watchRows(Array.from(containers));
        for (const container of containers) {
            for (const button of container.querySelectorAll('button')) {
                if (button.id.startsWith('mwi-')) continue;
                const short = SHORT_LABELS[button.textContent.trim()];
                if (!short) {
                    if (button.hasAttribute(SHORT_LABEL_ATTR)) unmark(button);
                    continue;
                }
                if (button.getAttribute(SHORT_LABEL_ATTR) === short) continue;
                // Read before the stylesheet zeroes it; a button already marked keeps its saved size
                const fontSize = button.style.getPropertyValue(FONT_VAR) || getComputedStyle(button).fontSize;
                button.style.setProperty(FONT_VAR, fontSize);
                button.setAttribute(SHORT_LABEL_ATTR, short);
                // The hover keeps the game's full wording, unless the game gave the button a title of its own
                if (!button.hasAttribute('title')) {
                    button.setAttribute('title', button.textContent.trim());
                    button.setAttribute(TITLE_ATTR, '');
                }
            }
        }
    }

    /**
     * Follow text changes inside every nav row. Switching between a single-level book and the
     * all-levels view can make React reuse a button and only rewrite its text, which no childList
     * watch on the body reports; a stale mark would then show "All Levels" on Refresh. The popout
     * marketplace can open over a full one left mounted beneath it, and both rows are marked.
     * @param {Element[]} rows - Every nav row in the page
     */
    _watchRows(rows) {
        if (rows.length === this.watchedRows.length && rows.every((row, i) => row === this.watchedRows[i])) return;
        this.rowObserver?.disconnect();
        this.watchedRows = rows;
        if (!rows.length) return;
        if (!this.rowObserver) this.rowObserver = new MutationObserver(() => this._update());
        for (const row of rows) {
            this.rowObserver.observe(row, { characterData: true, childList: true, subtree: true });
        }
    }

    /**
     * Tear down the watcher, the stylesheet and every mark.
     * @returns {void}
     */
    cleanup() {
        try {
            this.watcher?.();
            this.watcher = null;
            this.rowObserver?.disconnect();
            this.rowObserver = null;
            this.watchedRows = [];
            removeStyles(SHORT_LABELS_STYLE_ID);
            document.querySelectorAll(`button[${SHORT_LABEL_ATTR}]`).forEach(unmark);
        } catch (error) {
            console.error('[Market Nav Short Labels] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

/**
 * Remove everything this feature put on a button.
 * @param {HTMLButtonElement} button - A marked game button
 */
function unmark(button) {
    button.removeAttribute(SHORT_LABEL_ATTR);
    button.style.removeProperty(FONT_VAR);
    if (button.hasAttribute(TITLE_ATTR)) {
        button.removeAttribute('title');
        button.removeAttribute(TITLE_ATTR);
    }
}

const marketNavShortLabels = new MarketNavShortLabels();
export default marketNavShortLabels;
