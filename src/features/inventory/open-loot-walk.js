/**
 * Open loot walk
 *
 * Started from a custom inventory tab's "Open loot" button. It takes the tab's loot stacks one at a time, in tab
 * order, and opens each at the most it can (the stack, or the keys held).
 *
 * **Two presses per stack, one game action.** The first (the header button, then Next) closes a left over "Opened
 * Loot" window and brings up the game's own item popup with the amount set: client state only. The second ("Open N")
 * presses the game's Open button once, on the live button found again on the next task, through its own React
 * handler. The stack is finished only when the server answers with `loot_opened` for that item, so a press the game
 * ignores is reported, never assumed. A press of the game's own Open button counts the same. Nothing advances to
 * the next stack by itself.
 *
 * The walk lives in memory: a reload, a character switch or Stop ends it.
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
    findItemMenu,
    findOpenButton,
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
import { makeDraggable } from '../../utils/floating-panel.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { PANEL_Z_CAP, registerFloatingPanel, unregisterFloatingPanel } from '../../utils/panel-z-index.js';
import { restoreGeometry, saveGeometry, saveCollapsed, wasCollapsed } from '../../utils/panel-geometry.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';

const GEOMETRY_KEY = 'open-loot-walk';
export const PANEL_ID = 'mwi-open-loot-walk';
/**
 * Above the "Opened Loot" window, which Treasure Tracker lifts to PANEL_Z_CAP + 1 (its popup to + 2), so Next can
 * be pressed while the loot is still on screen
 */
export const WALK_Z = PANEL_Z_CAP + 3;
/** How often the popup is looked at while it is being brought up */
const TICK_MS = 100;
/** How long the amount is put right: auto-all presses All up to 400 ms after the popup opens */
const SETTLE_MS = 1000;
/** When the tile is clicked again if no popup has appeared, and how many clicks at most */
const RECLICK_MS = 400;
const MAX_CLICKS = 3;
/** How long a stack that vanished waits for its `loot_opened` before the step calls it gone */
const GONE_GRACE_MS = 1500;
/** An unopened chest must beat opening it by this much before the step says so */
const SELL_MARGIN = 1.05;
const WARN_COLOR = '#f5c542';

const TEXT = {
    opening: 'Bringing up the item popup…',
    ready: 'Popup ready. Press Open.',
    noTile: "Can't find the stack in the inventory. Show the inventory and press again.",
    noMenu: 'The item popup did not open. Press Open to try again.',
    closed: 'The item popup was not open. Press Open again once it shows.',
    amount: (count) => `Amount set to ${formatWithSeparator(count)}. Press Open again.`,
    noButton: "Can't tell the game's Open button apart here. Press it yourself.",
    disabled: "The game's Open button is not enabled.",
    went: "The game's Open button went away. Press Open again.",
    waiting: 'Waiting for the game…',
    noAnswer: "The game didn't answer. Check the inventory, then press Open again.",
    switched: 'Character switched. The walk ended.',
};

/** @param {HTMLElement} button A compact game button is 24px tall: give a finger 28 */
function fingerSize(button) {
    if (hasCoarsePointer()) Object.assign(button.style, { minHeight: '28px', minWidth: '28px' });
}

/** Swap a button's game look (its hover listeners read `_restBg` and `_hoverBg` when they fire) */
function restyle(button, variant) {
    const scratch = styleGameButton(document.createElement('button'), variant, true);
    button._restBg = scratch._restBg;
    button._hoverBg = scratch._hoverBg;
    button.style.background = scratch._restBg;
    button.dataset.variant = variant;
}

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
    return `value ${prefix}${formatKMB(worth.value)} after tax`;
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
        this.unsubscribers = [];
        this.panelCleanup = null;
        this.collapsed = false;
        this._reset();
    }

    /** @private */
    _reset() {
        this.tabName = '';
        this.characterId = null;
        this.steps = [];
        this.index = 0;
        this.skipped = [];
        this.opened = [];
        this.waiting = false;
        /** After a stack is finished or gone: the line saying so, until Next */
        this.result = null;
        this.message = '';
        this.ending = null;
    }

    /** The step waiting to be opened, or null */
    currentStep() {
        return this.active && !this.result ? this.steps[this.index] || null : null;
    }

    /**
     * Start a walk over a tab's items and bring up the first stack's popup.
     * @param {{tabName: string, entries: Array<string>}} params
     * @returns {{started: boolean, shown?: boolean, message: string}}
     */
    start({ tabName = '', entries = [] } = {}) {
        if (this.active) return { started: false, message: 'Loot is already being opened.' };
        if (transmuteQueueWalk?.active) return { started: false, message: 'Stop the alchemy walk first.' };
        if (craftingPlanWalk?.active) return { started: false, message: 'Stop the crafting walk first.' };
        this._removePanel();
        this._reset();
        this.tabName = tabName;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        const { items, skipped } = classifyLootEntries(entries);
        this.skipped = [...skipped];
        this.steps = items.map((item) => ({ ...item }));
        if (this.steps.length === 0) {
            this.ending = 'empty';
            this.message = `Nothing in ${tabName || 'this tab'} can be opened now.`;
            this._render();
            return { started: false, shown: true, message: this.message };
        }
        this.active = true;
        this._listen();
        this._startExpectedValue();
        this._beginStep(0);
        return { started: true, message: '' };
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
        this.message = '';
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
     * Client state only: close the loot window, click the stack's tile and put the amount in the popup.
     * @param {Object} step
     * @private
     */
    _present(step) {
        this.timers.clearAll();
        closeLootModal();
        step.problem = TEXT.opening;
        const started = Date.now();
        let clicks = 0;
        let clickedAt = 0;
        const look = () => {
            if (this.currentStep() !== step || this.waiting) return;
            const elapsed = Date.now() - started;
            const menu = findItemMenu(step.hrid);
            const before = step.problem;
            if (menu) {
                step.problem = TEXT.ready;
                if (elapsed <= SETTLE_MS) setAmount(menu, step.count);
            } else if (clicks < MAX_CLICKS && (clicks === 0 || Date.now() - clickedAt >= RECLICK_MS)) {
                clicks++;
                clickedAt = Date.now();
                if (!clickInventoryTile(step.hrid)) step.problem = TEXT.noTile;
                else step.problem = TEXT.opening;
            } else if (elapsed > SETTLE_MS && step.problem === TEXT.opening) {
                step.problem = TEXT.noMenu;
            }
            if (before !== step.problem) this._render();
            if (elapsed <= SETTLE_MS) this.timers.scheduleTimeout(look, TICK_MS);
        };
        look();
        this._render();
    }

    /**
     * The player's main button: Next after a finished stack, else Open.
     * @returns {boolean} Whether a press was sent to the game
     */
    press() {
        if (this.active && this.result) {
            if (this._sameCharacter()) this._beginStep(this.index + 1);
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
            this.message = '';
            this._present(step);
            // With no tile to click, the step's own line says why
            return this._say(step.problem === TEXT.noTile ? '' : TEXT.closed);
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
        this.message = TEXT.waiting;
        this._render();
        // After the player's own click has finished, on the live button as it is then. One call of the button's own
        // handler and no DOM click behind it: nothing here can press twice
        this.timers.scheduleTimeout(() => {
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
        }, 0);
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

    /** The player's Stop, or Close once ended. */
    stop() {
        if (this.active) this._end('stopped');
        else this._removePanel();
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
        this._finishStep(`Opened ${formatWithSeparator(count)} ${step.name} · ${worthText(worth)}`);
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
    }

    /** Show what happened and wait for Next; after the last stack, the summary. @private */
    _finishStep(text) {
        this.timers.clearAll();
        this.waiting = false;
        this.message = '';
        this.result = text;
        if (this.index + 1 >= this.steps.length) this._end('done');
        else this._render();
    }

    /** @private */
    _summary() {
        const count = this.opened.reduce((sum, item) => sum + item.count, 0);
        const stacks = this.opened.length === 1 ? '1 stack' : `${this.opened.length} stacks`;
        let text = `opened ${formatWithSeparator(count)} from ${stacks}`;
        if (this.skipped.length) text += `, skipped ${this.skipped.length}`;
        if (this.opened.length) {
            const total = { value: 0, unpriced: 0, estimated: 0 };
            for (const { worth } of this.opened) {
                total.value += worth?.value || 0;
                total.unpriced += worth ? worth.unpriced : 1;
                total.estimated += worth?.estimated || 0;
            }
            text += ` · ${worthText(total)}`;
        }
        return text;
    }

    /** @private */
    _end(how) {
        this.timers.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this.waiting = false;
        this.ending = how;
        if (how === 'switched') {
            this.result = null;
            this.message = TEXT.switched;
        } else {
            this.message = `${how === 'stopped' ? 'Stopped' : 'Done'}: ${this._summary()}`;
        }
        this._render();
    }

    /** @private */
    _say(text) {
        this.message = text;
        this._render();
        return false;
    }

    /* ---------- Panel ---------- */

    /** @private */
    _render() {
        if (typeof document === 'undefined') return;
        const panel = this._ensurePanel();
        panel.dataset.active = String(this.active);
        const body = panel.querySelector('[data-role="body"]');
        const lines = [];
        const line = (text, role, color) => {
            const el = document.createElement('div');
            el.textContent = text;
            el.dataset.role = role;
            if (color) el.style.color = color;
            lines.push(el);
        };

        const step = this.currentStep();
        let worse = null;
        if (step) {
            line(
                `Stack ${this.index + 1} of ${this.steps.length}: ${step.name} ×${formatWithSeparator(step.held)}`,
                'step'
            );
            if (step.keyHrid) {
                line(
                    `Uses ${formatWithSeparator(step.count)} ${lootName(step.keyHrid)} ` +
                        `(${formatWithSeparator(step.keys)} held)`,
                    'keys'
                );
                if (step.count < step.held) {
                    line(
                        `Only enough keys for ${formatWithSeparator(step.count)} of ${formatWithSeparator(step.held)}`,
                        'short',
                        WARN_COLOR
                    );
                }
            }
            worse = sellsForMore(step.hrid);
            if (worse) {
                line(
                    `Sells for more unopened: ${formatKMB(worse.sell)} each after tax, opening averages ` +
                        formatKMB(worse.open),
                    'sells',
                    WARN_COLOR
                );
            }
            line(this.message || step.problem || '', 'status', this.message ? WARN_COLOR : GAME_COLORS.textDim);
        } else {
            if (this.result) line(this.result, 'last', GAME_COLORS.good);
            if (this.active) {
                const next = this.steps[this.index + 1];
                line(`Next, stack ${this.index + 2} of ${this.steps.length}: ${next.name}`, 'step');
            } else if (this.message) {
                line(this.message, 'step');
            }
        }
        for (const item of this.skipped) {
            line(`Skipped ${item.name}: ${item.reason}`, 'skipped', GAME_COLORS.textDim);
        }
        body.replaceChildren(...(this.collapsed ? lines.filter((el) => el.dataset.role === 'step') : lines));
        panel.querySelector('[data-role="collapse"]').textContent = this.collapsed ? '▸' : '▾';

        const open = panel.querySelector('[data-role="open"]');
        const skip = panel.querySelector('[data-role="skip"]');
        const paused = this.active && Boolean(this.result);
        // Folded, only Stop stays: a press without the lines above it would be blind
        open.hidden = this.collapsed || (!step && !paused);
        open.disabled = this.waiting;
        open.textContent = step ? `Open ${formatWithSeparator(step.count)}` : 'Next';
        skip.hidden = this.collapsed || !step;
        skip.disabled = this.waiting;
        if (open.dataset.variant !== (worse ? 'quiet' : 'primary')) {
            restyle(open, worse ? 'quiet' : 'primary');
            restyle(skip, worse ? 'primary' : 'quiet');
        }
        panel.querySelector('[data-role="stop"]').textContent = this.active ? 'Stop' : 'Close';
    }

    /** @private */
    _ensurePanel() {
        let panel = document.getElementById(PANEL_ID);
        if (panel) return panel;
        panel = document.createElement('div');
        panel.id = PANEL_ID;
        Object.assign(panel.style, {
            position: 'fixed',
            zIndex: String(WALK_Z),
            top: '80px',
            left: '8px',
            maxWidth: 'min(420px, calc(100vw - 16px))',
            padding: '8px 10px',
            background: GAME_FRAME.background,
            border: GAME_FRAME.border,
            borderRadius: GAME_FRAME.borderRadius,
            boxShadow: GAME_FRAME.boxShadow,
            color: GAME_COLORS.text,
            fontSize: '0.8rem',
            lineHeight: '1.4',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
        });
        // The game closes its item popup on a press outside it. A press on the walk's buttons must not reach that
        // listener, or "Open N" would close the popup it is about to press
        const keepPopup = (element) => {
            const stop = (event) => event.stopPropagation();
            for (const type of [
                'click',
                'mousedown',
                'mouseup',
                'pointerdown',
                'pointerup',
                'touchstart',
                'touchend',
            ]) {
                element.addEventListener(type, stop);
            }
        };
        const handle = document.createElement('div');
        handle.dataset.role = 'handle';
        Object.assign(handle.style, {
            fontWeight: '600',
            cursor: 'move',
            touchAction: 'none',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
        });
        const title = document.createElement('span');
        title.textContent = `Open loot${this.tabName ? ` — ${this.tabName}` : ''}`;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.dataset.role = 'collapse';
        Object.assign(toggle.style, {
            background: 'none',
            border: 'none',
            color: GAME_COLORS.text,
            cursor: 'pointer',
            padding: '0 4px',
            font: 'inherit',
        });
        if (hasCoarsePointer()) Object.assign(toggle.style, { minWidth: '28px', minHeight: '28px' });
        toggle.addEventListener('click', () => {
            this.collapsed = !this.collapsed;
            saveCollapsed(GEOMETRY_KEY, this.collapsed);
            this._render();
        });
        keepPopup(toggle);
        handle.append(title, toggle);
        const body = document.createElement('div');
        body.dataset.role = 'body';
        const buttons = document.createElement('div');
        buttons.dataset.role = 'buttons';
        Object.assign(buttons.style, { display: 'flex', gap: '6px', flexWrap: 'wrap' });
        const add = (text, role, variant, onClick) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.dataset.role = role;
            button.dataset.variant = variant;
            styleGameButton(button, variant, true);
            fingerSize(button);
            button.addEventListener('click', onClick);
            buttons.appendChild(button);
        };
        // The second click of a double click is not a second decision: Next turns into Open under the pointer
        add('Next', 'open', 'primary', (event) => {
            if (!(event.detail > 1)) this.press();
        });
        add('Skip', 'skip', 'quiet', (event) => {
            if (!(event.detail > 1)) this.skip();
        });
        add('Stop', 'stop', 'quiet', () => this.stop());
        keepPopup(buttons);
        panel.append(handle, body, buttons);
        markToolashaSurface(panel, 'panel');
        document.body.appendChild(panel);
        // Kept inside the window and under the text settings; its z-index stays its own, above the loot window
        registerFloatingPanel(panel, { managedZ: false });
        const width = panel.getBoundingClientRect().width || 0;
        panel.style.left = `${Math.max(8, Math.round(((window.innerWidth || 0) - width) / 2))}px`;
        restoreGeometry(panel, GEOMETRY_KEY, { width: 200, height: 80 }).catch((error) =>
            console.error('[OpenLootWalk] Restoring the panel position failed:', error)
        );
        const foldedBefore = this.collapsed;
        wasCollapsed(GEOMETRY_KEY).then((saved) => {
            if (this.collapsed !== foldedBefore || !panel.isConnected || saved === this.collapsed) return;
            this.collapsed = saved;
            this._render();
        });
        const detach = makeDraggable(panel, handle, (position) => {
            saveGeometry(GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        this.panelCleanup = () => {
            detach?.();
            unregisterFloatingPanel(panel);
        };
        return panel;
    }

    /** @private */
    _removePanel() {
        this.panelCleanup?.();
        this.panelCleanup = null;
        if (typeof document !== 'undefined') document.getElementById(PANEL_ID)?.remove();
    }

    /** Tear everything down (tests, a feature disable). */
    reset() {
        this.timers.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this._removePanel();
        this._reset();
    }
}

const openLootWalk = new OpenLootWalk();

export default openLootWalk;
