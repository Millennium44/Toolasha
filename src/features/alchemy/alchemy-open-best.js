/**
 * The item menu's Alchemize button opens on the alchemy tab that pays best.
 *
 * The press is told by what it does, not by the button's translated label: the game's `handleAlchemizeItem` holds
 * the pressed stack in `alchemyItemOverrideData` until a timer it sets clears it. A click on one of the game's
 * buttons in the item menu schedules a read before that timer. Toolasha's own trips click no menu button.
 *
 * Navigation only: one tab click per press. Nothing is queued, started or typed. Whenever the answer is not certain
 * (a missing price, nothing loaded, the player moved on) the game's own tab stays. An action whose outputs have real
 * buyers opens before a richer one without them; when only the second kind is left it opens, and says so.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { requestExpectedValue } from './alchemy-catalyst-mark.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import { ALCHEMY_TAB_TYPES, getAlchemyTabElements } from './alchemy-tabs.js';
import { selectAlchemyTab } from '../../utils/alchemy-navigation.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { getGameObject } from '../../utils/item-navigation.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { alchemyActionBlock, availableAlchemyActions, rankAlchemyActions } from '../../utils/transmute-queue-items.js';
import { buyersText } from '../../utils/alchemy-buyers.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { showToast } from '../../utils/toast.js';

export const SETTING = 'alchemy_openBestAction';
/** How long expected values may take before the game's tab is left as it is */
export const EXPECTED_VALUE_WAIT_MS = 1500;
const POLL_MS = 100;
/** Longest the panel may take to show the pressed item */
export const PANEL_WAIT_MS = 600;
/** A click in any of these while a press is pending is the player taking over */
const PANEL_SELECTOR = '[class*="AlchemyPanel_"], [class*="SkillActionDetail_"], [class*="ItemSelector_"]';
const MENU_SELECTOR = '[class*="Item_actionMenu"]';
const TABS_SELECTOR = '[class*="AlchemyPanel_tabsComponentContainer"]';

/**
 * Whether a click landed on one of the game's own buttons in an item menu.
 * @param {EventTarget|null} target
 * @returns {boolean}
 */
function isGameMenuButton(target) {
    const button = target?.closest?.('button');
    const menu = button?.closest(MENU_SELECTOR);
    if (!menu) return false;
    for (let node = button; node && node !== menu; node = node.parentElement) {
        if (/(^|\s)(mwi|toolasha)-/.test(node.getAttribute('class') || '')) return false;
    }
    return true;
}

/**
 * Whether the alchemy panel's input slot holds this item at this level.
 * @param {string} itemHrid
 * @param {number} level
 * @returns {boolean}
 */
function panelShows(itemHrid, level) {
    const tile = document.querySelector(
        '[class*="SkillActionDetail_alchemyComponent"] [class*="SkillActionDetail_itemRequirements"] [class*="Item_itemContainer"]'
    );
    const use = tile?.querySelector('svg use');
    const icon = (use?.getAttribute('href') || use?.getAttribute('xlink:href') || '').split('#')[1];
    if (!icon || `/items/${icon}` !== itemHrid) return false;
    const badge = /\+(\d+)/.exec(tile.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '');
    return (badge ? Number(badge[1]) : 0) === level;
}

/** @returns {boolean} Whether the bag still holds the stack */
function isHeld(itemHrid, level) {
    return (dataManager.getInventory?.() || []).some(
        (item) =>
            item?.itemHrid === itemHrid &&
            (!item.itemLocationHrid || item.itemLocationHrid === '/item_locations/inventory') &&
            (Number(item.enhancementLevel) || 0) === level &&
            (item.count == null || item.count > 0)
    );
}

const selectedTabIndex = () => getAlchemyTabElements().findIndex((tab) => tab.getAttribute('aria-selected') === 'true');

class AlchemyOpenBest {
    constructor() {
        this.isInitialized = false;
        this.timers = createTimerRegistry();
        /** Raised by anything that cancels the press being worked on */
        this.press = 0;
        /** Settles the poll a cancel is about to unschedule */
        this.wake = null;
        this.clickHandler = null;
        this.switchHandler = null;
    }

    /** Start watching for the Alchemize press */
    initialize() {
        if (this.isInitialized || !config.getSetting(SETTING)) return;
        this.isInitialized = true;
        // Capture phase: the read is scheduled before the game's handler runs, so it fires before the game's clear
        this.clickHandler = (event) => this._onClick(event);
        document.addEventListener('click', this.clickHandler, true);
        this.switchHandler = () => this._cancel();
        dataManager.on('character_switching', this.switchHandler);
    }

    /** @private */
    _cancel() {
        this.press += 1;
        this.timers.clearAll();
        this.wake?.();
        this.wake = null;
    }

    /** @private */
    _onClick(event) {
        // A tab, slot or button the player (or another part of Toolasha) presses on the panel wins
        if (event.target?.closest?.(PANEL_SELECTOR)) {
            this._cancel();
            return;
        }
        if (!isGameMenuButton(event.target)) return;
        this._cancel();
        const press = this.press;
        this.timers.scheduleTimeout(() => this._readPress(press), 0);
    }

    /** @private */
    _readPress(press) {
        if (press !== this.press) return;
        const hash = getGameObject()?.state?.alchemyItemOverrideData?.itemHash;
        const { itemHrid, level } = parseItemHash(hash);
        if (!itemHrid) return;
        // One more turn: the game's own clear (and its move off the Current Action tab) comes first
        this.timers.scheduleTimeout(() => this._openBest(press, itemHrid, level), 0);
    }

    /** @private */
    async _openBest(press, itemHrid, level) {
        try {
            if (press !== this.press || !(await this._panelReady(press, itemHrid, level))) return;
            const strip = document.querySelector(TABS_SELECTOR);
            if (press !== this.press || !strip) return;
            const startTab = selectedTabIndex();
            const characterId = dataManager.getCurrentCharacterId?.();
            const stillWanted = () =>
                press === this.press &&
                config.getSetting(SETTING) &&
                dataManager.getCurrentCharacterId?.() === characterId &&
                strip.isConnected &&
                selectedTabIndex() === startTab &&
                panelShows(itemHrid, level) &&
                isHeld(itemHrid, level);

            const details = dataManager.getItemDetails?.(itemHrid);
            // A refined item's own action is Unrefine, which this does not weigh
            if (details?.alchemyDetail?.unrefineDetail) return;
            const candidates = availableAlchemyActions(details).filter(
                (type) => !alchemyActionBlock(type, itemHrid, alchemyProfitCalculator)
            );
            if (candidates.length === 0) return;

            if (!(await this._expectedValuesReady(stillWanted)) || !stillWanted()) return;

            const rank = rankAlchemyActions(itemHrid, candidates, alchemyProfitCalculator, level);
            if (!rank?.settled) return;
            const tab = getAlchemyTabElements()[ALCHEMY_TAB_TYPES.indexOf(rank.action)];
            if (!tab || tab.disabled || tab.getAttribute('aria-disabled') === 'true') return;
            await selectAlchemyTab(rank.action, this.timers.scheduleTimeout, stillWanted);
            // The panel on the opened tab says so itself, unless its profit is turned off
            const note = buyersText(rank);
            if (note && !config.getSetting('actionPanel_showProfitDetail')) {
                const action = rank.action.charAt(0).toUpperCase() + rank.action.slice(1);
                showToast(`${action} is best only at the asking price: ${note}.`);
            }
        } catch (error) {
            console.error('[AlchemyOpenBest] Opening the best action failed:', error);
        }
    }

    /**
     * Wait, briefly, for the tab strip and the pressed item in the slot: the game may draw either late.
     * @private
     */
    _panelReady(press, itemHrid, level) {
        const ready = () => Boolean(document.querySelector(TABS_SELECTOR)) && panelShows(itemHrid, level);
        if (ready()) return true;
        return new Promise((resolve) => {
            let unwatch = null;
            let timer = null;
            const done = (result) => {
                unwatch?.();
                this.timers.cancelTimeout(timer);
                this.wake = null;
                resolve(result);
            };
            unwatch = createMutationWatcher(
                document.body,
                () => {
                    if (press === this.press && ready()) done(true);
                },
                { childList: true, subtree: true, attributes: true, characterData: true },
                'AlchemyOpenBest'
            );
            timer = this.timers.scheduleTimeout(() => done(false), PANEL_WAIT_MS);
            this.wake = () => done(false);
        });
    }

    /** @private */
    async _expectedValuesReady(stillWanted) {
        if (expectedValueCalculator.isInitialized) return true;
        requestExpectedValue();
        for (let waited = 0; waited < EXPECTED_VALUE_WAIT_MS; waited += POLL_MS) {
            await new Promise((resolve) => {
                this.wake = resolve;
                this.timers.scheduleTimeout(resolve, POLL_MS);
            });
            if (!stillWanted()) return false;
            if (expectedValueCalculator.isInitialized) return true;
        }
        return false;
    }

    /** Stop watching and drop a pending press */
    disable() {
        this._cancel();
        if (this.clickHandler) {
            document.removeEventListener('click', this.clickHandler, true);
            this.clickHandler = null;
        }
        if (this.switchHandler) {
            dataManager.off?.('character_switching', this.switchHandler);
            this.switchHandler = null;
        }
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const alchemyOpenBest = new AlchemyOpenBest();

export default alchemyOpenBest;
