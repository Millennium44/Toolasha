/**
 * Market Back Button
 *
 * A browser-like Back button left of the "Marketplace" title. It remembers the item pages
 * (item and enhancement level) the marketplace has shown, however they were opened, and each
 * press opens the one before. Memory only, cleared on a character switch.
 *
 * With the item grid or another marketplace tab showing, Back opens the item that was open last.
 * A press is one navigation through `navigateToMarketplace`; nothing is bought or listed, and
 * nothing moves while an order form or dialog is open.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { navigateToMarketplace, canOpenInMarketplace } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { addStyles } from '../../utils/dom.js';
import { GAME } from '../../utils/selectors.js';

export const BACK_BUTTON_ID = 'mwi-market-back';
const ANCHOR_ID = 'mwi-market-back-anchor';
const STYLE_ID = 'mwi-market-back-style';
const PANEL_CLASS = 'MarketplacePanel_marketplacePanel';
const TITLE_SEL = '[class*="MarketplacePanel_title"]';
const MODAL_SEL = '[class*="Modal_modalContainer"]';
export const HISTORY_LIMIT = 20;

// The anchor takes no room, so the centered title stays where the game put it and keeps its height
const CSS = `
    #${ANCHOR_ID} {
        position: relative; display: inline-block; flex: 0 0 auto; align-self: center;
        width: 0; height: 0; vertical-align: middle;
    }
    #${BACK_BUTTON_ID} {
        position: absolute; right: 8px; top: 0; transform: translateY(-50%);
        box-sizing: border-box; height: 32px; min-width: 32px; white-space: nowrap;
    }
    @media (max-width: 768px) {
        #${BACK_BUTTON_ID} { padding: 0; }
        #${BACK_BUTTON_ID} > span { display: none; }
    }
`;

const samePage = (a, b) => !!a && !!b && a.hrid === b.hrid && a.level === b.level;

/**
 * The pages seen, oldest first. Only a change of what is showing adds a step, so the page still on
 * screen just after a press is not recorded again.
 * @returns {{see: Function, target: Function, back: Function, clear: Function}}
 */
export function createPageHistory() {
    let pages = [];
    let shown = null;
    const target = () => {
        const top = pages[pages.length - 1];
        return (samePage(shown, top) ? pages[pages.length - 2] : top) || null;
    };
    return {
        /** @param {{hrid: string, level: number}|null} page - The item page showing, null for none */
        see(page) {
            if (samePage(page, shown) || (!page && !shown)) return;
            shown = page;
            if (page && !samePage(page, pages[pages.length - 1])) {
                pages = [...pages, page].slice(-HISTORY_LIMIT);
            }
        },
        /** @returns {{hrid: string, level: number}|null} Where Back would go */
        target,
        /**
         * @param {function(Object): boolean} open - Navigates; false leaves the history alone
         */
        back(open) {
            const page = target();
            if (!page) return;
            const leaving = samePage(shown, pages[pages.length - 1]);
            if (open(page) && leaving) pages = pages.slice(0, -1);
        },
        clear() {
            pages = [];
            shown = null;
        },
    };
}

/**
 * The item page a marketplace panel is showing. Hidden tabs inside the panel count as not showing;
 * the whole panel being hidden does not, or a page opened from elsewhere would be missed.
 * @param {Element} panel - The marketplace panel
 * @returns {{hrid: string, level: number}|null}
 */
function readPage(panel) {
    const current = panel.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
    if (!current) return null;
    const hidden = current.closest('[class*="TabPanel_hidden"]');
    if (hidden && panel.contains(hidden)) return null;
    const hrid = itemHridFromIcon(current, dataManager.getInitClientData()?.itemDetailMap);
    if (!hrid) return null;
    const badge = current.querySelector('[class*="Item_enhancementLevel"]')?.textContent.match(/\+(\d+)/);
    return { hrid, level: badge ? parseInt(badge[1], 10) : 0 };
}

/**
 * The panel on show. The game can keep a hidden copy mounted, and its popout marketplace sits over
 * the full one, so the last one not behind a hidden tab wins; with all hidden, the last one.
 * @returns {Element|undefined}
 */
function activePanel() {
    const panels = Array.from(document.querySelectorAll(GAME.MARKETPLACE_PANEL));
    return panels.filter((panel) => !panel.closest('[class*="TabPanel_hidden"]')).pop() || panels.pop();
}

class MarketBackButton {
    constructor() {
        this.isInitialized = false;
        this.history = createPageHistory();
        this.panels = new Map(); // panel element -> stop watching it
        this.unregister = [];
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_backButton')) return;
        this.isInitialized = true;

        // Only the marketplace panel itself is watched, so nothing runs while it is not there
        const catchUp = () => document.querySelectorAll(GAME.MARKETPLACE_PANEL).forEach((el) => this._watch(el));
        this.unregister.push(domObserver.onClass('MarketBackButton', PANEL_CLASS, (panel) => this._watch(panel)));
        this.unregister.push(domObserver.onReady('MarketBackButtonCatchUp', catchUp));

        const forget = () => {
            this.history.clear();
            this._removeButton();
        };
        dataManager.on('character_switching', forget);
        this.unregister.push(() => dataManager.off('character_switching', forget));
        catchUp();
    }

    _watch(panel) {
        if (!this.isInitialized || this.panels.has(panel)) return;
        for (const [old, stop] of this.panels) {
            if (old.isConnected) continue;
            stop();
            this.panels.delete(old);
        }
        // No attributeFilter: it would drop changes to the icon's namespaced xlink:href
        this.panels.set(
            panel,
            createMutationWatcher(panel, () => this._update(), {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
            })
        );
        this._update();
    }

    _update() {
        const panel = this.isInitialized && activePanel();
        if (!panel) return;
        this.history.see(readPage(panel));
        this._draw(panel);
    }

    /** Writes only on a change: the panel's watcher sees these writes too */
    _draw(panel) {
        const title =
            panel.querySelector(TITLE_SEL) ||
            panel.parentElement?.querySelector(TITLE_SEL) ||
            document.querySelector(TITLE_SEL);
        const target = this.history.target();
        if (!title || !target || !canOpenInMarketplace(target.hrid)) {
            title?.querySelector(`#${ANCHOR_ID}`)?.remove();
            return;
        }

        let anchor = title.querySelector(`#${ANCHOR_ID}`);
        if (!anchor) {
            anchor = this._makeButton(panel);
            addStyles(CSS, STYLE_ID);
            // A flex gap after the empty anchor would move the title; take it back
            const gap = parseFloat(window.getComputedStyle(title).columnGap);
            if (gap > 0) anchor.style.marginRight = `-${gap}px`;
            title.prepend(anchor);
        }

        const name = dataManager.getItemDetails(target.hrid)?.name || target.hrid.split('/').pop();
        const hint = `Back to ${name}${target.level ? ` +${target.level}` : ''}`;
        const button = anchor.firstElementChild;
        if (button.title !== hint) {
            button.title = hint;
            button.setAttribute('aria-label', hint);
        }
    }

    _makeButton(panel) {
        const anchor = document.createElement('span');
        anchor.id = ANCHOR_ID;
        const button = document.createElement('button');
        button.type = 'button';
        button.id = BACK_BUTTON_ID;
        button.className = 'Button_button__1Fe9z Button_small__3fqC7';
        const word = document.createElement('span');
        word.textContent = ' Back';
        button.append('←', word);
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            // Never move the page under an order form or a dialog; a dialog the marketplace is in does not count
            if (Array.from(document.querySelectorAll(MODAL_SEL)).some((modal) => !modal.contains(panel))) return;
            this._update();
            this.history.back((page) => navigateToMarketplace(page.hrid, page.level));
            this._draw(panel);
        });
        anchor.appendChild(button);
        return anchor;
    }

    _removeButton() {
        document.querySelectorAll(`#${ANCHOR_ID}`).forEach((el) => el.remove());
    }

    disable() {
        this.isInitialized = false;
        this.unregister.forEach((stop) => stop());
        this.unregister = [];
        this.panels.forEach((stop) => stop());
        this.panels.clear();
        this.history.clear();
        this._removeButton();
        document.getElementById(STYLE_ID)?.remove();
    }

    cleanup() {
        this.disable();
    }
}

const marketBackButton = new MarketBackButton();
export default marketBackButton;
