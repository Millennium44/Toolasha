/**
 * Open loot walk
 *
 * Run from a custom inventory tab's own "Open loot" button. It takes the tab's loot stacks one at a time, in tab
 * order, and opens each at the most it can (the stack, or the keys held). There is no panel: while it runs, the
 * walk's controls sit on the spot where the header button was pressed, above the "Opened Loot" window, and do not
 * move when the inventory scrolls or redraws. The main button covers that spot at one width for the whole walk.
 *
 * The game closes its item popup on a press outside it. Every press on the controls reaches that listener except
 * the one on "Open N", which would close the popup it is about to press. A popup that is still up anyway is pressed
 * outside by the walk before it brings up the next one.
 *
 * **Two presses per stack, one game action.** The first (the header button, then Next) closes a left over "Opened
 * Loot" window and any other item popup and brings up the game's own item popup for the stack, with the amount
 * set: client state only. The second ("Open N") presses the game's Open button once, on the live button found
 * again on the next task, through its own React handler. The stack is finished only when the server answers with
 * `loot_opened` for that item, so a press the game ignores is reported, never assumed. A press of the game's own
 * Open button counts the same. Nothing advances to the next stack by itself.
 *
 * The walk lives in memory: a reload, a character switch, the tab's button going away or the x ends it.
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import transmuteQueueWalk, { ACCEPT_TIMEOUT_MS } from '../alchemy/transmute-queue-walk.js';
import { isDisabledButton } from '../alchemy/transmute-queue-game.js';
import {
    amountInput,
    clickInventoryTile,
    closeLootModal,
    dismissItemMenus,
    findItemMenu,
    findOpenButton,
    itemMenus,
    setAmount,
} from './open-loot-game.js';
import { classifyLootEntries, lootName, openableNow } from '../../utils/open-loot-items.js';
import { expectedValueCalculator } from '../../utils/bundle-bridge.js';
import { getItemPrices } from '../../utils/market-data.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { getKeyCostInfo } from '../../utils/key-cost.js';
import { valueMark } from '../../utils/chest-value-minimum.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';

export const PANEL_ID = 'mwi-open-loot-walk';
/**
 * Above the "Opened Loot" window, which Treasure Tracker lifts to PANEL_Z_CAP + 1 (its popup to + 2), so Next can
 * be pressed while the loot is still on screen
 */
export const WALK_Z = PANEL_Z_CAP + 3;
/** How often the popup is looked at while it is being brought up */
const TICK_MS = 100;
/** How long the amount is put right: auto-all presses All up to 400 ms after the popup opens */
const SETTLE_MS = 1500;
/** How long a dismissed popup is given to leave before it is pressed outside again, and how often at most */
const DISMISS_MS = 400;
const MAX_DISMISSALS = 2;
/** How often the header is checked for the tab's button, and how long it may be missing (a redraw) */
const WATCH_MS = 250;
const HEADER_GONE_MS = 1000;
/** How long the closing summary stays when nothing is pressed */
export const SUMMARY_MS = 15000;
/** The main button's width for the whole walk, so no label moves either of its edges */
const MAIN_WIDTH = 150;
/** Room the closing summary wants beside the button before it goes under it instead */
const SUMMARY_WIDTH = 180;
/** The game flags a message sent within 100 ms of an untrusted click: keep the walk's own well clear of a press */
const SYNTHETIC_GAP_MS = 150;
/** When the tile is clicked again if no popup has appeared, and how many clicks at most */
const RECLICK_MS = 400;
const MAX_CLICKS = 3;
/** How long a stack that vanished waits for its `loot_opened` before the step calls it gone */
const GONE_GRACE_MS = 1500;
/** An unopened chest must beat opening it by this much before the step says so */
const SELL_MARGIN = 1.05;
const WARN_COLOR = '#f5c542';

/** Each state the player may have to act on: the full sentence (hover) and the few words beside the button */
const TEXT = {
    noTile: ["Can't find the stack in the inventory. Show the inventory and press again.", 'show the inventory'],
    noMenu: ['The item popup did not open. Press Open to try again.', 'no popup, press again'],
    closed: ['The item popup was not open. Press Open again once it shows.', 'popup was closed, press again'],
    stuck: ['Another item popup would not close. Close it yourself.', 'close the other popup'],
    amount: (count) => [`Amount set to ${formatWithSeparator(count)}. Press Open again.`, 'amount set, press again'],
    noButton: ["Can't tell the game's Open button apart here. Press it yourself.", "press the game's Open"],
    disabled: ["The game's Open button is not enabled.", 'Open is disabled'],
    went: ["The game's Open button went away. Press Open again.", 'press again'],
    noAnswer: ["The game didn't answer. Check the inventory, then press Open again.", 'no answer, press again'],
};

/**
 * What an opening paid, by the expected-value calculator's own prices (after tax).
 * @param {Array<{itemHrid: string, count: number}>} gained
 * @returns {{value: number, unpriced: number, estimated: number}|null} Null while the calculator cannot answer
 */
export function valueLoot(gained) {
    const calculator = expectedValueCalculator();
    if (!calculator?.isInitialized) return null;
    let value = 0;
    let unpriced = 0;
    let estimated = 0;
    for (const item of gained || []) {
        const resolved = item?.itemHrid ? calculator.resolveDropValue(item.itemHrid) : null;
        if (!Number.isFinite(resolved?.value)) {
            unpriced++;
            continue;
        }
        const sold = resolved.needsTax && dataManager.getItemDetails?.(item.itemHrid)?.isTradable === true;
        const each = sold ? calculatePriceAfterTax(resolved.value, calculator.MARKET_TAX) : resolved.value;
        value += each * (item.count || 0);
        unpriced += resolved.missingCount || 0;
        if (resolved.estimated || resolved.estimatedCount > 0) estimated++;
    }
    return { value, unpriced, estimated };
}

/** @param {{value: number, unpriced: number, estimated: number}|null} worth @returns {string} */
function worthText(worth) {
    if (!worth || (worth.unpriced > 0 && !(worth.value > 0))) return 'value unknown';
    const { prefix } = valueMark({ minimum: worth.unpriced > 0, guess: worth.estimated > 0 });
    return `${prefix}${formatKMB(worth.value)}`;
}

/**
 * Whether selling a chest unopened clearly beats opening it: the bid after tax against the expected contents less
 * the key. Said only when every figure is a real, complete one.
 * @param {string} hrid
 * @returns {{sell: number, open: number}|null}
 */
export function sellsForMore(hrid) {
    try {
        const details = dataManager.getItemDetails?.(hrid);
        const calculator = expectedValueCalculator();
        if (!details?.isTradable || !calculator?.isInitialized || isIronCowCharacter()) return null;
        const prices = getItemPrices(hrid);
        if (!prices || prices.bidEstimated || !(prices.bid > 0)) return null;
        const contents = calculator.calculateContainerValue(hrid);
        if (!Number.isFinite(contents?.expectedValue) || contents.missingCount > 0 || contents.estimatedCount > 0) {
            return null;
        }
        let key = 0;
        if (details.openKeyItemHrid) {
            // The key as the chest value panels cost it (bought or crafted, by the pricing mode)
            const cost = getKeyCostInfo(details.openKeyItemHrid);
            if (cost.estimated || !(cost.unitCost > 0)) return null;
            key = cost.unitCost;
        }
        const sell = calculatePriceAfterTax(prices.bid, calculator.MARKET_TAX);
        const open = contents.expectedValue - key;
        return sell > Math.max(0, open) * SELL_MARGIN ? { sell, open } : null;
    } catch (error) {
        console.error('[OpenLootWalk] Sell comparison failed:', error);
        return null;
    }
}

class OpenLootWalk {
    constructor() {
        this.active = false;
        this.timers = createTimerRegistry();
        /** Timers that outlive a step: the header watch, the closing summary, a popup's second dismissal */
        this.watch = createTimerRegistry();
        this.unsubscribers = [];
        this.summaryCleanup = null;
        this._reset();
    }

    /** @private */
    _reset() {
        this.tabId = null;
        this.characterId = null;
        this.steps = [];
        this.index = 0;
        this.skipped = [];
        this.opened = [];
        this.waiting = false;
        /** After a stack is finished or gone: the line saying so, until Next */
        this.result = null;
        /** A state to say, as `[sentence, few words]` */
        this.message = null;
        /** The header button's rectangle at the press that started the walk */
        this.spot = null;
        /** When the walk last dispatched an untrusted event of its own */
        this.syntheticAt = 0;
    }

    /** The step waiting to be opened, or null */
    currentStep() {
        return this.active && !this.result ? this.steps[this.index] || null : null;
    }

    /** Whether a walk is running for a tab: its header keeps the button meanwhile @param {string} tabId */
    isRunningFor(tabId) {
        return this.active && this.tabId === tabId;
    }

    /**
     * Start a walk over a tab's items and bring up the first stack's popup.
     * @param {{tabId: string, anchor: Element, entries: Array<string>}} params - `anchor`: the header button pressed
     * @returns {{started: boolean, message: string}}
     */
    start({ tabId = null, anchor = null, entries = [] } = {}) {
        if (this.active) return { started: false, message: 'Loot is already being opened.' };
        // The next press clears the last walk's summary, whether or not it can start one
        this.watch.clearAll();
        this._removeControls();
        if (transmuteQueueWalk?.active) return { started: false, message: 'Stop the alchemy walk first.' };
        if (craftingPlanWalk?.active) return { started: false, message: 'Stop the crafting walk first.' };
        const { items, skipped } = classifyLootEntries(entries);
        if (items.length === 0) return { started: false, message: 'Nothing here can be opened.' };
        this._reset();
        this.tabId = tabId;
        this.spot = anchor?.getBoundingClientRect() || null;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        this.skipped = [...skipped];
        this.steps = items.map((item) => ({ ...item }));
        this.active = true;
        this._listen();
        this._watchHeader();
        this._startExpectedValue();
        this._beginStep(0);
        return { started: true, message: '' };
    }

    /**
     * End the walk once the tab's header no longer carries the button: the view was left, the tab removed or hidden
     * under a closed parent, or the button turned off. A header merely scrolled away or hidden still has it.
     * @private
     */
    _watchHeader() {
        let missingSince = null;
        const look = () => {
            if (!this.active) return;
            const drawn = [...document.querySelectorAll('.toolasha-ct-loot-btn')].some(
                (button) => button.dataset.tabId === this.tabId
            );
            // While the game hides the inventory, the custom tabs put their redraw off and the header is gone
            const inventory = document.querySelector('[class*="Inventory_items"]');
            const unseen = !inventory || inventory.closest('[class*="TabPanel_hidden"]');
            if (drawn || unseen) missingSince = null;
            else if (missingSince === null) missingSince = Date.now();
            else if (Date.now() - missingSince >= HEADER_GONE_MS) {
                this._end('left');
                return;
            }
            this.watch.scheduleTimeout(look, WATCH_MS);
        };
        this.watch.scheduleTimeout(look, WATCH_MS);
    }

    /** Ask the calculator to start (its own setting may be off) and redraw when it can price. @private */
    async _startExpectedValue() {
        const calculator = expectedValueCalculator();
        if (!calculator || calculator.isInitialized) return;
        try {
            await calculator.initialize();
        } catch (error) {
            console.error('[OpenLootWalk] Expected value start failed:', error);
        }
        if (this.active) this._render();
    }

    /** @private */
    _listen() {
        const onLoot = (data, context) => this._onLootOpened(data, context);
        webSocketHook.on('loot_opened', onLoot);
        this.unsubscribers.push(() => webSocketHook.off('loot_opened', onLoot));
        const onItems = () => this._onItemsUpdated();
        dataManager.on('items_updated', onItems);
        this.unsubscribers.push(() => dataManager.off?.('items_updated', onItems));
        const onSwitch = () => this._end('switched');
        dataManager.on('character_switching', onSwitch);
        this.unsubscribers.push(() => dataManager.off?.('character_switching', onSwitch));
        // A turned phone or a resized window: keep the controls inside it
        const onResize = () => this._render();
        window.addEventListener('resize', onResize);
        this.unsubscribers.push(() => window.removeEventListener('resize', onResize));
    }

    /** Whether the walk's character is still the one playing; ends the walk when not. @private */
    _sameCharacter() {
        if (dataManager.getCurrentCharacterId?.() === this.characterId) return true;
        this._end('switched');
        return false;
    }

    /**
     * Show a stack and bring up its popup. A stack that can no longer be opened is skipped.
     * @param {number} index
     * @private
     */
    _beginStep(index) {
        this.timers.clearAll();
        this.result = null;
        this.waiting = false;
        this.message = null;
        this.index = index;
        const step = this.steps[index];
        if (!step) {
            this._end('done');
            return;
        }
        const now = openableNow(step.hrid);
        if (now.count <= 0) {
            this.skipped.push({ hrid: step.hrid, name: step.name, reason: now.reason });
            this._beginStep(index + 1);
            return;
        }
        Object.assign(step, now);
        this._present(step);
    }

    /**
     * Client state only: close the loot window and any other item popup, click the stack's tile and put the amount
     * in its popup.
     * @param {Object} step
     * @private
     */
    _present(step) {
        this.timers.clearAll();
        closeLootModal();
        step.problem = null;
        let settleFrom = null;
        let startedAt = null;
        let clicks = 0;
        let clickedAt = 0;
        let dismissals = 0;
        let dismissedAt = 0;
        const look = () => {
            if (this.currentStep() !== step || this.waiting) return;
            if (startedAt === null) startedAt = Date.now();
            const before = step.problem;
            let menu = findItemMenu(step.hrid);
            let stale = itemMenus().filter((other) => other !== menu);
            if (stale.length && dismissals < MAX_DISMISSALS) {
                if (dismissals === 0 || Date.now() - dismissedAt >= DISMISS_MS) {
                    dismissals++;
                    dismissedAt = Date.now();
                    // The press outside closes this stack's popup too, if it was up: click its tile again
                    this._dismiss();
                    clicks = 0;
                }
                menu = findItemMenu(step.hrid);
                stale = itemMenus().filter((other) => other !== menu);
            }
            // Nothing is brought up until the old popups are gone, or have outlasted every try
            const waitingForOld =
                stale.length && (dismissals < MAX_DISMISSALS || Date.now() - dismissedAt < DISMISS_MS);
            if (!waitingForOld) {
                // The time to put the amount right runs from the tile click, not from the wait for old popups
                if (settleFrom === null) settleFrom = Date.now();
                if (menu) {
                    step.problem = stale.length ? TEXT.stuck : null;
                    if (Date.now() - settleFrom <= SETTLE_MS) setAmount(menu, step.count);
                } else if (clicks < MAX_CLICKS && (clicks === 0 || Date.now() - clickedAt >= RECLICK_MS)) {
                    clicks++;
                    clickedAt = Date.now();
                    this.syntheticAt = clickedAt;
                    step.problem = clickInventoryTile(step.hrid) ? null : TEXT.noTile;
                } else if (Date.now() - settleFrom > SETTLE_MS && !step.problem) {
                    step.problem = TEXT.noMenu;
                }
            }
            if (before !== step.problem) this._render();
            const settling = settleFrom === null || Date.now() - settleFrom <= SETTLE_MS;
            if (settling && Date.now() - startedAt <= SETTLE_MS * 4) this.timers.scheduleTimeout(look, TICK_MS);
        };
        // On the next task: the press that asked for this is still bubbling, and would close what it brings up
        this.timers.scheduleTimeout(look, 0);
        this._render();
    }

    /** @private */
    _dismiss() {
        if (dismissItemMenus()) this.syntheticAt = Date.now();
    }

    /**
     * The player's main button: Next after a finished stack, else Open.
     * @returns {boolean} Whether a press was sent to the game
     */
    press() {
        if (this.active && this.result) {
            // Next, or Done on the last stack: either way the loot window goes
            if (this._sameCharacter()) {
                closeLootModal();
                this._beginStep(this.index + 1);
            }
            return false;
        }
        const step = this.currentStep();
        if (!step || !this._sameCharacter() || this.waiting) return false;

        const now = openableNow(step.hrid);
        if (now.count <= 0) {
            this._drop(step, now.reason);
            return false;
        }
        Object.assign(step, now);
        const menu = findItemMenu(step.hrid);
        if (!menu) {
            // Closed, or showing another item: bring it back and leave the open to the next press
            this.message = null;
            this._present(step);
            // With no tile to click, the step's own state says why
            return this._say(step.problem === TEXT.noTile ? null : TEXT.closed);
        }
        // A changed amount only fixes the box: the game's button still holds the old one until it redraws
        if (!amountInput(menu)) return this._say(TEXT.noButton);
        if (!setAmount(menu, step.count)) {
            return this._say(TEXT.amount(step.count));
        }
        const button = findOpenButton(menu, step.count);
        if (!button) return this._say(TEXT.noButton);
        if (isDisabledButton(button)) return this._say(TEXT.disabled);

        this.timers.clearAll();
        this.waiting = true;
        this.message = null;
        this._render();
        // After the player's own click has finished, on the live button as it is then. One call of the button's own
        // handler and no DOM click behind it: nothing here can press twice
        this.timers.scheduleTimeout(
            () => {
                if (this.currentStep() !== step || !this.waiting || !this._sameCharacter()) return;
                const liveMenu = findItemMenu(step.hrid);
                const live =
                    liveMenu && Number(amountInput(liveMenu)?.value) === step.count
                        ? findOpenButton(liveMenu, step.count)
                        : null;
                const how =
                    live && !isDisabledButton(live)
                        ? clickThroughReact(live, { reactFirst: true, ownHandlerOnly: true })
                        : 'none';
                if (how === 'none') {
                    this.waiting = false;
                    this._say(TEXT.went);
                }
            },
            Math.max(0, this.syntheticAt + SYNTHETIC_GAP_MS - Date.now())
        );
        this.timers.scheduleTimeout(() => {
            if (this.currentStep() !== step || !this.waiting) return;
            this.waiting = false;
            this._say(TEXT.noAnswer);
        }, ACCEPT_TIMEOUT_MS);
        return true;
    }

    /** The player's Skip: the next stack's popup, nothing sent. */
    skip() {
        const step = this.currentStep();
        if (!step || this.waiting || !this._sameCharacter()) return;
        this.skipped.push({ hrid: step.hrid, name: step.name, reason: 'skipped' });
        this._beginStep(this.index + 1);
    }

    /** The player's x. */
    stop() {
        if (this.active) this._end('stopped');
        else this._removeControls();
    }

    /**
     * The server's answer. It finishes the step only when it names the step's item: whoever pressed Open.
     * @private
     */
    _onLootOpened(data, context) {
        if (!this.active || dataManager.isFromActiveSocket?.(context) === false) return;
        const step = this.steps[this.index];
        // A step already dropped as gone still takes its answer, should it arrive late
        if (!step || (this.result && !step.gone) || data?.openedItem?.itemHrid !== step.hrid) return;
        if (!this._sameCharacter()) return;
        if (step.gone) {
            step.gone = false;
            this.skipped = this.skipped.filter((item) => item.hrid !== step.hrid);
        }
        const count = Number(data.openedItem.count) || 1;
        const worth = valueLoot(data.gainedItems);
        this.opened.push({ hrid: step.hrid, name: step.name, count, worth });
        this._finishStep(`Opened ${formatWithSeparator(count)} ${step.name} · ${worthText(worth)} after tax`);
    }

    /** A stack that leaves the bag on its own, or changes, before it is opened. @private */
    _onItemsUpdated() {
        const step = this.currentStep();
        if (!step || this.waiting) return;
        const now = openableNow(step.hrid);
        if (now.count > 0) {
            if (now.count === step.count && now.keys === step.keys) return;
            Object.assign(step, now);
            const menu = findItemMenu(step.hrid);
            if (menu) setAmount(menu, step.count);
            this._render();
            return;
        }
        // The game's own Open may empty the stack before its loot_opened arrives: give the answer time to land
        this.timers.scheduleTimeout(() => {
            if (this.currentStep() !== step || this.waiting) return;
            const later = openableNow(step.hrid);
            if (later.count <= 0) this._drop(step, later.reason);
        }, GONE_GRACE_MS);
    }

    /** @private */
    _drop(step, reason) {
        step.gone = true;
        this.skipped.push({ hrid: step.hrid, name: step.name, reason });
        this._finishStep(`${step.name}: ${reason}`);
        // Said beside the button too: the player did not ask for this skip
        if (this.active) this._say([`${step.name}: ${reason}`, `${step.name}: ${reason}`]);
    }

    /** Show what happened and wait for Next, or Done after the last stack. @private */
    _finishStep(text) {
        this.timers.clearAll();
        this.waiting = false;
        this.message = null;
        this.result = text;
        this._render();
    }

    /** The closing words: what was opened, what it was worth, and any chest left for want of a key. @private */
    _summary() {
        const count = this.opened.reduce((sum, item) => sum + item.count, 0);
        const total = { value: 0, unpriced: 0, estimated: 0 };
        for (const { worth } of this.opened) {
            total.value += worth?.value || 0;
            total.unpriced += worth ? worth.unpriced : 1;
            total.estimated += worth?.estimated || 0;
        }
        let text = `Opened ${formatWithSeparator(count)}`;
        if (this.opened.length) text += ` · ${worthText(total)}`;
        const keyless = this.skipped.filter((item) => item.keyMissing).map((item) => item.reason);
        for (const reason of new Set(keyless)) text += ` · ${reason}`;
        return text;
    }

    /** @private */
    _skippedLines() {
        return this.skipped.map((item) =>
            item.reason === 'skipped' ? `Skipped ${item.name}` : `Skipped ${item.name}: ${item.reason}`
        );
    }

    /**
     * @param {'done'|'stopped'|'switched'|'left'} how
     * @private
     */
    _end(how) {
        const unconfirmed = this.waiting;
        this.timers.clearAll();
        this.watch.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this.waiting = false;
        // A summary only for a walk the player finished, with something to say
        let summary = this._summary();
        if (unconfirmed) summary += ' · last open unconfirmed';
        if ((how === 'done' || how === 'stopped') && summary !== 'Opened 0') this._showSummary(summary);
        else this._removeControls();
        this._closePopups();
    }

    /** Close the walk's last popup, look again once a fading one should have gone, and say if it stayed. @private */
    _closePopups() {
        this._dismiss();
        if (!itemMenus().length) return;
        this.watch.scheduleTimeout(() => {
            this._dismiss();
            this.watch.scheduleTimeout(() => {
                const note = document.querySelector(`#${PANEL_ID}[data-active="false"] [data-role="note"]`);
                if (note && itemMenus().length) note.textContent += ' · close the item popup';
            }, DISMISS_MS);
        }, DISMISS_MS);
    }

    /** @private */
    _say(message) {
        this.message = message;
        this._render();
        return false;
    }

    /* ---------- Controls ---------- */

    /**
     * Where the controls go: the main button covers the pressed header button's spot, and keeps its width. Skip
     * and x follow it, under it when there is no room to the right.
     * @private
     */
    _place(box) {
        const spot = this.spot;
        const height = spot?.height || (hasCoarsePointer() ? 28 : 18);
        const windowWidth = window.innerWidth || 0;
        const width = Math.max(MAIN_WIDTH, Math.ceil(spot?.width || 0));
        const left = Math.max(4, Math.min(spot?.left ?? 8, windowWidth - width - 4));
        const top = Math.max(4, Math.min(spot?.top ?? 80, (window.innerHeight || 0) - height - 4));
        Object.assign(box.style, {
            left: `${Math.round(left)}px`,
            top: `${Math.round(top)}px`,
            maxWidth: `${Math.max(width, windowWidth - Math.round(left) - 4)}px`,
        });
        // The text size setting zooms a surface's children: undo it for the sizes, so the button covers the spot
        const zoom = parseFloat(getComputedStyle(box.firstElementChild).zoom) || 1;
        for (const button of box.querySelectorAll('button')) button.style.height = `${Math.round(height / zoom)}px`;
        box.querySelector('[data-role="open"]').style.width = `${Math.round(width / zoom)}px`;
    }

    /** @private */
    _ensureControls() {
        let box = document.getElementById(PANEL_ID);
        if (box) return box;
        box = document.createElement('div');
        box.id = PANEL_ID;
        Object.assign(box.style, {
            position: 'fixed',
            zIndex: String(WALK_Z),
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '2px',
            // Only the buttons and the text take presses; the box itself covers nothing
            pointerEvents: 'none',
        });
        const row = document.createElement('div');
        row.dataset.role = 'buttons';
        Object.assign(row.style, { display: 'flex', flexWrap: 'wrap', gap: '2px 4px' });
        const add = (role, text, onClick) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.dataset.role = role;
            Object.assign(button.style, {
                boxSizing: 'border-box',
                background: GAME_COLORS.raisedMore,
                border: `1px solid ${GAME_COLORS.border}`,
                borderRadius: '3px',
                color: GAME_COLORS.text,
                cursor: 'pointer',
                fontFamily: 'inherit',
                fontSize: '11px',
                lineHeight: '1.3',
                padding: '0 4px',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                minWidth: hasCoarsePointer() ? '28px' : '0',
                pointerEvents: 'auto',
            });
            // The game closes its item popup on a press outside it, and "Open N" must not be that press. Every
            // other press reaches the game, which closes a popup the walk is done with
            for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend']) {
                button.addEventListener(type, (event) => {
                    if (button.dataset.opens) event.stopPropagation();
                });
            }
            button.addEventListener('click', (event) => {
                // Read before the press: Next turns into "Open N" inside this very click
                if (button.dataset.opens) event.stopPropagation();
                // The second click of a double click is not a second decision
                if (!(event.detail > 1)) onClick();
            });
            row.appendChild(button);
        };
        add('open', '', () => this.press());
        add('skip', 'Skip', () => this.skip());
        add('stop', '×', () => this.stop());
        const note = document.createElement('div');
        note.dataset.role = 'note';
        Object.assign(note.style, {
            background: GAME_FRAME.background,
            border: GAME_FRAME.border,
            borderRadius: '3px',
            padding: '0 4px',
            fontSize: '11px',
            lineHeight: '1.4',
            pointerEvents: 'auto',
        });
        box.append(row, note);
        markToolashaSurface(box, 'panel');
        document.body.appendChild(box);
        return box;
    }

    /** @private */
    _render() {
        if (typeof document === 'undefined' || !this.active) return;
        const box = this._ensureControls();
        box.dataset.active = 'true';
        const role = (name) => box.querySelector(`[data-role="${name}"]`);
        const open = role('open');
        const skip = role('skip');
        const step = this.currentStep();
        const title = [];
        const notes = [];
        let worse = null;
        // Only an "Open N" press keeps itself from the game (see _ensureControls)
        open.dataset.opens = step ? 'true' : '';
        if (step) {
            open.textContent = `Open ${formatWithSeparator(step.count)} · ${this.index + 1}/${this.steps.length}`;
            title.push(`${step.name} ×${formatWithSeparator(step.held)}`);
            if (step.keyHrid) {
                title.push(
                    `Uses ${formatWithSeparator(step.count)} ${lootName(step.keyHrid)} ` +
                        `(${formatWithSeparator(step.keys)} held)`
                );
            }
            const state = this.message || step.problem;
            if (state) {
                title.push(state[0]);
                notes.push(state[1]);
            }
            if (step.keyHrid && step.count < step.held) {
                const short = `${formatWithSeparator(step.count)} of ${formatWithSeparator(step.held)}`;
                title.push(`Only enough keys for ${short}`);
                notes.push(`keys for ${short}`);
            }
            worse = sellsForMore(step.hrid);
            if (worse) {
                title.push(
                    `Sells for more unopened: ${formatKMB(worse.sell)} each after tax, opening averages ` +
                        formatKMB(worse.open)
                );
                notes.push('sells for more unopened');
            }
        } else {
            const next = this.steps[this.index + 1];
            open.textContent = next
                ? `Next · ${this.index + 2}/${this.steps.length}`
                : `Done · ${this.steps.length}/${this.steps.length}`;
            title.push(this.result);
            if (next) title.push(`Next: ${next.name}`);
            if (this.message) notes.push(this.message[1]);
        }
        title.push(...this._skippedLines());
        open.title = title.join('\n');
        open.disabled = this.waiting;
        open.style.opacity = this.waiting ? '0.5' : '1';
        skip.hidden = !step;
        skip.disabled = this.waiting;
        // A warning colors the button it is about: Skip when selling beats opening
        const mark = (button, on) => {
            button.style.borderColor = on ? WARN_COLOR : GAME_COLORS.border;
            button.style.color = on ? WARN_COLOR : GAME_COLORS.text;
        };
        mark(open, notes.length > 0 && !worse);
        mark(skip, Boolean(worse));
        const note = role('note');
        note.textContent = notes.join(' · ');
        note.title = open.title;
        note.style.color = WARN_COLOR;
        note.hidden = notes.length === 0;
        this._place(box);
    }

    /**
     * The controls give way to a line beside the header button's spot, until the next walk or a while.
     * @param {string} text
     * @private
     */
    _showSummary(text) {
        const box = this._ensureControls();
        box.dataset.active = 'false';
        box.querySelector('[data-role="buttons"]').style.display = 'none';
        const note = box.querySelector('[data-role="note"]');
        note.hidden = false;
        note.textContent = text;
        note.title = ['Value is after tax.', ...this._skippedLines()].join('\n');
        note.style.color = GAME_COLORS.good;
        note.addEventListener('click', () => this._removeControls());
        this._place(box);
        // Right of the button, where it is on screen again; under it when the window is too narrow for that
        const beside = (this.spot?.left ?? 8) + (this.spot?.width || 0) + 6;
        if (beside + SUMMARY_WIDTH <= (window.innerWidth || 0)) box.style.left = `${Math.round(beside)}px`;
        else box.style.top = `${parseFloat(box.style.top) + (this.spot?.height || 18) + 2}px`;
        box.style.maxWidth = `${Math.max(0, (window.innerWidth || 0) - parseFloat(box.style.left) - 4)}px`;
        const clear = () => this._removeControls();
        dataManager.on('character_switching', clear);
        this.summaryCleanup = () => dataManager.off?.('character_switching', clear);
        this.watch.scheduleTimeout(clear, SUMMARY_MS);
    }

    /** @private */
    _removeControls() {
        this.summaryCleanup?.();
        this.summaryCleanup = null;
        if (typeof document !== 'undefined') document.getElementById(PANEL_ID)?.remove();
    }

    /** Tear everything down (tests, a feature disable). */
    reset() {
        this.timers.clearAll();
        this.watch.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this._removeControls();
        this._reset();
    }
}

const openLootWalk = new OpenLootWalk();

export default openLootWalk;
