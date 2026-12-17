/**
 * Transmute queue walk.
 *
 * Started from a custom inventory tab's "Queue transmutes" button. It takes the tab's items one at a time, in tab
 * order, and for each opens Alchemy → Transmute on the item, sets Repeat to ∞ (an item that transmutes back into
 * itself keeps going until the stack is gone) and puts the best held catalyst in the slot. The player then presses
 * Queue it, which is one press of the game's own Add Queue button, or Skip.
 *
 * **One user press is one game action.** Opening the panel, typing ∞ and choosing the catalyst are client state.
 * The only thing that reaches the server is Add Queue, pressed once per Queue it through the game's React handler
 * (`clickThroughReact(button, { reactFirst: true })`) on the live host button, found again at press time, on the
 * next task after the player's own click. The walk moves on only when the server answers with a new transmute row
 * for the step's item (`actions_updated`), so a press the game ignores is reported, never assumed. A press of the
 * game's own Add Queue counts the same.
 *
 * The best catalyst is the alchemy panel's own rule (`computeCatalystAnswer` and `rankCatalystOptions`, as the
 * catalyst picker's mark draws it); a best catalyst the player does not hold is named with a rough count to buy,
 * and the best one they do hold goes in the slot meanwhile.
 *
 * The walk lives in memory: a reload ends it, a character switch ends it, and Stop ends it.
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import alchemyActionProtection from './alchemy-action-protection.js';
import {
    computeCatalystAnswer,
    rankCatalystOptions,
    ownedCatalystCount,
    catalystName,
    requestExpectedValue,
} from './alchemy-catalyst-mark.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import {
    ALCHEMY_PANEL_SELECTOR,
    findAddQueueButton,
    isDisabledButton,
    readTransmuteSetup,
    selectCatalyst,
    setRepeatInfinite,
} from './transmute-queue-game.js';
import { navigateToAlchemyItem } from '../../utils/item-navigation.js';
import { selectAlchemyTab } from '../../utils/alchemy-navigation.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { readQueueSlots } from '../../utils/queue-slots.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { SKILLING_SPECIAL_STATS, talismanStat } from '../../utils/talisman-bonuses.js';
import { classifyTransmuteEntries, heldCounts, TRANSMUTE_ACTION } from '../../utils/transmute-queue-items.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { makeDraggable } from '../../utils/floating-panel.js';
import { registerFloatingPanel, unregisterFloatingPanel } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';

const PANEL_ID = 'mwi-transmute-queue-walk';
/** How long after Queue it the game has to answer with a new row before the press is called ignored */
export const ACCEPT_TIMEOUT_MS = 4000;
/** How often the panel is read while a step is set up and waiting */
const SETUP_TICK_MS = 250;
/** How long after a step opens the walk may put the panel right; after that the player is in charge of it */
const ASSERT_WINDOW_MS = 8000;
/** The amber the talisman advisor marks with: something for the player to act on */
const WARN_COLOR = '#f5c542';
/**
 * A protected item's Queue it is two presses, timed as the alchemy action protection times its own: the first arms
 * and locks for this long, the second (within the confirm window after that) queues.
 */
export const PROTECT_LOCK_MS = 3000;
export const PROTECT_CONFIRM_MS = 3000;
/** The status line's reserved height: two lines at the panel's line height */
const STATUS_MIN_HEIGHT = '2.8em';

/**
 * Mean copies per success of a drop table entry.
 * @param {Object} drop
 * @returns {number}
 */
function meanCount(drop) {
    const min = Number(drop?.minCount);
    const max = Number(drop?.maxCount);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) return (min + max) / 2;
    const count = Number(drop?.count);
    return Number.isFinite(count) && count > 0 ? count : 1;
}

/**
 * Catalysts a Repeat ∞ row on the whole stack is expected to use: one per success, less the share the talisman's
 * Conservation keeps (as the profit calculator charges it, successRate * (1 - conservation)). An action uses `bulk`
 * items and a success hands back `selfReturn` of the item on average, so the stack lasts
 * held / (bulk - p * selfReturn) actions; Conservation does not touch that.
 *
 * @param {{held: number, bulk: number, successRate: number, selfReturn?: number, conservation?: number}} input
 * @returns {number|null} Whole catalysts, or null when it cannot be said
 */
export function expectedCatalysts({ held, bulk, successRate, selfReturn = 0, conservation = 0 }) {
    const perAction = (bulk || 1) - successRate * selfReturn;
    if (!(held > 0) || !(successRate > 0) || !(perAction > 0)) return null;
    const kept = Math.min(1, Math.max(0, Number(conservation) || 0));
    return Math.ceil((held / perAction) * successRate * (1 - kept) - 1e-9);
}

/**
 * The catalyst a step puts in the slot, by the alchemy panel's own ranking.
 *
 * @param {{options: Array, skipped: string[], missingOutput: boolean, missingTea: boolean}|null} answer
 * @param {(hrid: string) => number} owned - Held count of a catalyst
 * @returns {{pick: string|null, best: string|null, label: string, buyHrid: string|null}} `pick` goes in the slot
 *   (null: none); `buyHrid` is a best catalyst the player holds none of
 */
export function chooseCatalyst(answer, owned) {
    const nameOf = (hrid) => (hrid ? catalystName({ hrid }) : 'none');
    if (!answer) return { pick: null, best: null, label: 'none (prices not loaded)', buyHrid: null };
    const { state, ranked, best } = rankCatalystOptions(answer.options);
    const partial = answer.skipped.length > 0 || answer.missingOutput || answer.missingTea;
    const qualifier = partial ? 'best by known prices' : 'best';
    if (state === 'none') {
        return { pick: null, best: null, label: 'none (no prices to compare)', buyHrid: null };
    }
    if (state === 'allTie') {
        return { pick: null, best: null, label: 'none (no catalyst changes profit)', buyHrid: null };
    }
    const heldOption = (list) => list.find((option) => !option.hrid || owned(option.hrid) > 0);
    if (state === 'tie') {
        const pick = heldOption(best) || heldOption(ranked) || null;
        const tied = heldOption(best) ? 'tied best' : `best held; ${best.map((o) => nameOf(o.hrid)).join(' and ')} tie`;
        return {
            pick: pick?.hrid ?? null,
            best: null,
            label: `${nameOf(pick?.hrid ?? null)} (${tied})`,
            buyHrid: null,
        };
    }
    const top = best[0];
    if (!top.hrid || owned(top.hrid) > 0) {
        return { pick: top.hrid, best: top.hrid, label: `${nameOf(top.hrid)} (${qualifier})`, buyHrid: null };
    }
    const fallback = heldOption(ranked) || null;
    return {
        pick: fallback?.hrid ?? null,
        best: top.hrid,
        label: `${nameOf(fallback?.hrid ?? null)} (best held)`,
        buyHrid: top.hrid,
    };
}

class TransmuteQueueWalk {
    constructor() {
        this.active = false;
        this.timers = createTimerRegistry();
        this.unsubscribers = [];
        this.panelCleanup = null;
        this._reset();
    }

    /** @private */
    _reset() {
        this.tabName = '';
        this.characterId = null;
        this.steps = [];
        this.index = 0;
        this.skipped = [];
        this.queued = [];
        this.queuedBefore = new Set();
        this.armed = null;
        this.waiting = false;
        this.message = '';
        this.ending = null;
    }

    /** The step on screen, or null */
    currentStep() {
        return this.active ? this.steps[this.index] || null : null;
    }

    /**
     * Start a walk over a tab's items.
     * @param {{tabName: string, entries: Array<string>}} params
     * @returns {{started: boolean, shown?: boolean, message: string}} `shown`: the walk's panel says why it did not
     *   start, so the caller need not
     */
    start({ tabName = '', entries = [] } = {}) {
        if (this.active) return { started: false, message: 'A transmute walk is already running.' };
        if (craftingPlanWalk?.active) {
            return { started: false, message: 'Finish or stop the crafting walk first.' };
        }
        this._removePanel();
        this._reset();
        this.tabName = tabName;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;

        const { items, skipped } = classifyTransmuteEntries(entries);
        this.skipped = [...skipped];
        for (const item of items) {
            const blocked = this._levelBlock(item.hrid);
            if (blocked) this.skipped.push({ hrid: item.hrid, name: item.name, reason: blocked });
            else this.steps.push({ ...item, status: 'pending' });
        }
        // Essence and crate drops price only once the expected-value calculator has run; when it has, this walk's
        // ranking is worked out again
        this.runId = (this.runId || 0) + 1;
        const runId = this.runId;
        this._afterExpectedValue(runId);

        if (this.steps.length === 0) {
            this.ending = 'empty';
            this.message = `Nothing in ${tabName || 'this tab'} can be transmuted now.`;
            this._render();
            return { started: false, shown: true, message: this.message };
        }

        this.active = true;
        this._listen();
        this._beginStep(0);
        return { started: true, message: '' };
    }

    /**
     * Wait for the expected-value calculator, then re-rank the current step's catalyst if this walk is still the one.
     * @param {number} runId
     * @returns {Promise<void>}
     * @private
     */
    async _afterExpectedValue(runId) {
        try {
            await requestExpectedValue();
        } catch (error) {
            console.error('[TransmuteQueueWalk] Expected value start failed:', error);
        }
        if (this.runId === runId) this._refreshCatalyst();
    }

    /**
     * Why an item cannot be transmuted at this character's alchemy level, or '' when it can.
     * @param {string} hrid
     * @returns {string}
     * @private
     */
    _levelBlock(hrid) {
        const gameData = dataManager.getInitClientData?.();
        const requirement = gameData?.actionDetailMap?.[TRANSMUTE_ACTION]?.levelRequirement;
        const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === '/skills/alchemy')?.level || 1;
        if (requirement?.skillHrid === '/skills/alchemy' && level < (requirement.level || 1)) {
            return `needs Alchemy level ${requirement.level}`;
        }
        try {
            const details = dataManager.getItemDetails?.(hrid);
            const base = alchemyProfitCalculator.baseSuccessRateFor?.('transmute', details) ?? null;
            const penalty = alchemyProfitCalculator.getUnderLevelPenalty?.(details?.itemLevel) ?? 0;
            const rate = alchemyProfitCalculator.calculateSuccessRateBreakdown?.(base, 0, null, penalty)?.total;
            if (base !== null && Number.isFinite(rate) && rate <= 0) return 'alchemy level too low to succeed';
        } catch (error) {
            console.error('[TransmuteQueueWalk] Level check failed:', error);
        }
        return '';
    }

    /** @private */
    _listen() {
        const onActions = (data) => this._onActionsUpdated(data);
        webSocketHook.on('actions_updated', onActions);
        this.unsubscribers.push(() => webSocketHook.off('actions_updated', onActions));
        const onItems = () => this._onItemsUpdated();
        dataManager.on('items_updated', onItems);
        this.unsubscribers.push(() => dataManager.off?.('items_updated', onItems));
        const onSwitch = () => this._end('switched');
        dataManager.on('character_switching', onSwitch);
        this.unsubscribers.push(() => dataManager.off?.('character_switching', onSwitch));
    }

    /** Ids of the transmute rows the queue holds now. @private */
    _transmuteIds() {
        return new Set(
            (dataManager.getCurrentActions?.() || [])
                .filter((row) => row?.actionHrid === TRANSMUTE_ACTION)
                .map((row) => row.id)
        );
    }

    /**
     * Open a step: re-check it is still held, check the queue has room, work out the catalyst, open the panel.
     * @param {number} index
     * @private
     */
    _beginStep(index) {
        this.timers.clearAll();
        this.index = index;
        this.waiting = false;
        this.message = '';
        this.armed = null;
        const step = this.steps[index];
        if (!step) {
            this._end('done');
            return;
        }
        const held = heldCounts(step.hrid).plain;
        if (held <= 0) {
            this._skip(step, 'no longer in the inventory');
            return;
        }
        step.held = held;
        const slots = readQueueSlots();
        if (slots && slots.free <= 0) {
            this._end('full');
            return;
        }

        this._chooseCatalyst(step);
        this.queuedBefore = this._transmuteIds();
        step.openedAt = Date.now();
        navigateToAlchemyItem(step.hrid, 'transmute');
        selectAlchemyTab('transmute', this.timers.scheduleTimeout, () => this.currentStep() === step);
        this._render();
        this.timers.scheduleTimeout(() => this._tick(step), SETUP_TICK_MS);
    }

    /** @private */
    _chooseCatalyst(step) {
        let answer = null;
        try {
            answer = computeCatalystAnswer('transmute', { itemHrid: step.hrid, enhancementLevel: 0 });
        } catch (error) {
            console.error('[TransmuteQueueWalk] Catalyst figures failed:', error);
        }
        const choice = chooseCatalyst(answer, ownedCatalystCount);
        step.catalyst = choice;
        step.buyCount = null;
        if (choice.buyHrid) {
            const key = answer?.options.find((option) => option.hrid === choice.buyHrid)?.key;
            step.buyCount = this._buyCount(step, key);
        }
    }

    /**
     * Work the current step's catalyst out again (a catalyst bought, the stack changed, essence and crate prices
     * arrived) and redraw. A changed pick reopens the short window in which the walk puts the slot right, and drops
     * an armed protection confirm, which was for the old setup; an unchanged one leaves both alone.
     * @private
     */
    _refreshCatalyst() {
        const step = this.currentStep();
        if (!step || this.waiting) return;
        const before = JSON.stringify([step.catalyst, step.buyCount]);
        const pickBefore = step.catalyst?.pick ?? null;
        this._chooseCatalyst(step);
        if (JSON.stringify([step.catalyst, step.buyCount]) === before) return;
        if ((step.catalyst?.pick ?? null) !== pickBefore) {
            step.openedAt = Date.now();
            if (this.armed) {
                this.armed = null;
                this.message = '';
            }
        }
        this._render();
    }

    /**
     * Rough count of the best catalyst the whole stack uses.
     * @param {Object} step
     * @param {string} key - The calculator's catalyst choice for it
     * @returns {number|null}
     * @private
     */
    _buyCount(step, key) {
        try {
            const terms = alchemyProfitCalculator.calculateTransmuteAttemptTerms?.(step.hrid, {
                useLiveSetup: true,
                catalystChoice: key,
            });
            const details = dataManager.getItemDetails?.(step.hrid);
            const bulk = terms?.bulkMultiplier || details?.alchemyDetail?.bulkMultiplier || 1;
            const self = (details?.alchemyDetail?.transmuteDropTable || []).find((drop) => drop.itemHrid === step.hrid);
            // A success hands back the mean count times the bulk multiplier, as the profit calculator counts it
            // (alchemy-profit-calculator.js selfReturnCount). Kept local: the shared self-return helper is not on main.
            const selfReturn = self ? (Number(self.dropRate) || 0) * meanCount(self) * bulk : 0;
            // The setup's Conservation, resolved as the profit calculator resolves it for alchemy
            const equipment = resolveActionContext('/action_types/alchemy')?.equipment ?? dataManager.getEquipment?.();
            const conservation = talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation) || 0;
            return expectedCatalysts({
                held: step.held,
                bulk,
                successRate: terms?.successRate,
                selfReturn,
                conservation,
            });
        } catch (error) {
            console.error('[TransmuteQueueWalk] Catalyst count failed:', error);
            return null;
        }
    }

    /**
     * One look at the panel. Inside the step's first seconds it puts the item, tab, ∞ and catalyst right; after that
     * it only reports what is off.
     * @param {Object} step
     * @private
     */
    _tick(step) {
        if (this.currentStep() !== step) return;
        const setup = readTransmuteSetup();
        const mayAssert = Date.now() - step.openedAt <= ASSERT_WINDOW_MS && !this.waiting;
        if (mayAssert && setup.panel) {
            if (setup.itemHrid !== step.hrid) {
                navigateToAlchemyItem(step.hrid, 'transmute');
            } else if (setup.tab !== null && setup.tab !== 'transmute') {
                selectAlchemyTab('transmute', this.timers.scheduleTimeout, () => this.currentStep() === step);
            } else {
                if (!setup.infinite) setRepeatInfinite(setup.panel);
                const pick = step.catalyst?.pick ?? null;
                if (pick && setup.catalyst !== pick) selectCatalyst(setup.panel, pick);
            }
        }
        if (this.armed && setup.itemHrid !== this.armed.hrid) this._disarm('');
        const before = step.problem;
        step.problem = this._problem(step, readTransmuteSetup());
        if (before !== step.problem) this._render();
        this.timers.scheduleTimeout(() => this._tick(step), SETUP_TICK_MS);
    }

    /**
     * What stops the panel from being the step's setup, in words, or '' when it is ready.
     * @param {Object} step
     * @param {Object} setup - From readTransmuteSetup
     * @returns {string}
     * @private
     */
    _problem(step, setup) {
        if (!setup.panel) return 'Opening Alchemy…';
        if (setup.itemHrid !== step.hrid) return `The panel does not show ${step.name} yet.`;
        if (setup.tab !== null && setup.tab !== 'transmute') return 'Open the Transmute tab.';
        if (!setup.infinite) return 'Set Repeat to ∞.';
        const pick = step.catalyst?.pick ?? null;
        if (setup.catalyst === undefined) return 'The catalyst slot cannot be read.';
        if (setup.catalyst !== pick) {
            const slotName = setup.catalyst ? catalystName({ hrid: setup.catalyst }) : 'nothing';
            return pick
                ? `The catalyst slot holds ${slotName}; choose ${catalystName({ hrid: pick })}.`
                : `The catalyst slot holds ${slotName}; remove it for no catalyst.`;
        }
        return '';
    }

    /**
     * The player's Queue it: one press of the game's Add Queue for the current step.
     * @returns {boolean} Whether a press was sent
     */
    queueIt() {
        const step = this.currentStep();
        if (!step) return false;
        if (dataManager.getCurrentCharacterId?.() !== this.characterId) {
            this._end('switched');
            return false;
        }
        // A late answer to an earlier press: the row is already there, so this press must not add a second
        if (this._takeNewRow(dataManager.getCurrentActions?.() || [])) return false;
        if (this.waiting) return false;

        const setup = readTransmuteSetup();
        const problem = this._problem(step, setup);
        if (problem) return this._say(problem);
        if (heldCounts(step.hrid).plain <= 0) {
            this._skip(step, 'no longer in the inventory');
            return false;
        }
        const slots = readQueueSlots();
        if (slots && slots.free <= 0) {
            this._end('full');
            return false;
        }
        const { button } = findAddQueueButton(setup.panel);
        if (!button) return this._say("Can't tell the game's Add Queue button apart here — press Add Queue yourself.");
        if (isDisabledButton(button)) return this._say("The game's Add Queue button is not enabled.");
        let category = null;
        try {
            category = alchemyActionProtection.protectedCategoryFor?.(button) ?? null;
        } catch (error) {
            console.error('[TransmuteQueueWalk] Protection check failed:', error);
        }
        if (category && !this._confirmedProtected(step, category)) return false;
        this.armed = null;

        this.waiting = true;
        this.message = 'Waiting for the game…';
        this._render();
        // After the player's own click has finished, on the live button as it is then. The press calls the button's
        // React handler directly and dispatches no DOM click, so the action protection's capture-phase guard never
        // sees it: a protected item's confirmation is the walk's own two presses (`_confirmedProtected`), once.
        this.timers.scheduleTimeout(() => {
            if (this.currentStep() !== step || !this.waiting) return;
            const live = findAddQueueButton(document.querySelector(ALCHEMY_PANEL_SELECTOR)).button;
            const how = live && !isDisabledButton(live) ? clickThroughReact(live, { reactFirst: true }) : 'none';
            if (how === 'none') {
                this.waiting = false;
                this._say("The game's Add Queue button went away — press Queue it again.");
            }
        }, 0);
        this.timers.scheduleTimeout(() => {
            if (this.currentStep() !== step || !this.waiting) return;
            if (this._takeNewRow(dataManager.getCurrentActions?.() || [])) return;
            this.waiting = false;
            this._say("The game didn't queue it — try Queue it again.");
        }, ACCEPT_TIMEOUT_MS);
        return true;
    }

    /**
     * The protected-category gate on Queue it: the first press arms and locks, a press while locked does nothing, and
     * a press in the confirm window that follows passes. Never a skip.
     * @param {Object} step
     * @param {string} categoryHrid
     * @returns {boolean} True when this press is the confirming one
     * @private
     */
    _confirmedProtected(step, categoryHrid) {
        const armed = this.armed;
        if (armed && armed.hrid === step.hrid && armed.confirmable) return true;
        if (armed && armed.hrid === step.hrid) return false;
        const name =
            dataManager.getItemDetails?.(categoryHrid)?.name ||
            String(categoryHrid)
                .replace('/item_categories/', '')
                .replace(/_/g, ' ')
                .replace(/^./, (c) => c.toUpperCase());
        const token = { hrid: step.hrid, confirmable: false };
        this.armed = token;
        this._say(`Protected category (${name})! Unlocks in 3s...`);
        this.timers.scheduleTimeout(() => {
            if (this.armed !== token || this.currentStep() !== step) return;
            token.confirmable = true;
            this._say('Protected category — press Queue it again to confirm.');
            this.timers.scheduleTimeout(() => {
                if (this.armed === token) this._disarm('Confirm window passed — press Queue it again');
            }, PROTECT_CONFIRM_MS);
        }, PROTECT_LOCK_MS);
        return false;
    }

    /** @private */
    _disarm(text) {
        this.armed = null;
        this._say(text);
    }

    /** The player's Skip. */
    skip() {
        const step = this.currentStep();
        if (step) this._skip(step, 'skipped');
    }

    /** The player's Stop. */
    stop() {
        if (this.active) this._end('stopped');
        else this._removePanel();
    }

    /** @private */
    _say(text) {
        this.message = text;
        this._render();
        return false;
    }

    /** @private */
    _skip(step, reason) {
        step.status = 'skipped';
        this.skipped.push({ hrid: step.hrid, name: step.name, reason });
        this._beginStep(this.index + 1);
    }

    /**
     * Take a transmute row for the current step's item that was not there when the step opened.
     * @param {Array} rows
     * @returns {boolean} Whether one was found (and the step finished)
     * @private
     */
    _takeNewRow(rows) {
        const step = this.currentStep();
        if (!step || !Array.isArray(rows)) return false;
        const added = rows.find(
            (row) =>
                row?.actionHrid === TRANSMUTE_ACTION &&
                !this.queuedBefore.has(row.id) &&
                parseItemHash(row.primaryItemHash).itemHrid === step.hrid
        );
        if (!added) return false;
        step.status = 'queued';
        const catalyst = added.secondaryItemHash ? parseItemHash(added.secondaryItemHash).itemHrid : null;
        const note = added.hasMaxCount
            ? ` (queued with a count of ${formatWithSeparator(Number(added.maxCount))})`
            : '';
        this.queued.push({ hrid: step.hrid, name: step.name, catalyst, note });
        this._beginStep(this.index + 1);
        return true;
    }

    /** @private */
    _onActionsUpdated(data) {
        if (!this.active) return;
        this._takeNewRow(data?.endCharacterActions);
    }

    /** An item that leaves the bag before it is queued is skipped. @private */
    _onItemsUpdated() {
        const step = this.currentStep();
        if (!step || this.waiting) return;
        if (heldCounts(step.hrid).plain <= 0) {
            this._skip(step, 'left the inventory');
            return;
        }
        const held = heldCounts(step.hrid).plain;
        if (held !== step.held) {
            step.held = held;
            this._render();
        }
        // A catalyst bought (the market link) or used changes which one is held
        this._refreshCatalyst();
    }

    /**
     * End the walk and leave its summary on screen.
     * @param {'done'|'stopped'|'full'|'switched'} how
     * @private
     */
    _end(how) {
        this.timers.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this.waiting = false;
        this.armed = null;
        this.ending = how;
        const left = this.steps.slice(this.index).filter((step) => step.status === 'pending');
        const names = (list) => list.map((item) => item.name).join(', ');
        if (how === 'switched') {
            this.message = 'Character switched — the walk ended.';
        } else if (how === 'full') {
            this.message = `Queue is full — ${left.length} item${left.length === 1 ? '' : 's'} not queued: ${names(left)}`;
        } else if (how === 'stopped') {
            this.message =
                `Stopped — queued ${this.queued.length}` + (left.length ? `; not queued: ${names(left)}` : '.');
        } else {
            this.message = `Done — queued ${this.queued.length}, skipped ${this.skipped.length}.`;
        }
        this._render();
    }

    /* ---------- Panel ---------- */

    /** @private */
    _render() {
        if (typeof document === 'undefined') return;
        const panel = this._ensurePanel();
        const body = panel.querySelector('[data-role="body"]');
        const lines = [];
        const line = (text, role, color) => {
            const el = document.createElement('div');
            el.textContent = text;
            if (role) el.dataset.role = role;
            if (color) el.style.color = color;
            lines.push(el);
            return el;
        };

        const step = this.currentStep();
        if (step) {
            const total = this.steps.length;
            line(`Step ${this.index + 1} of ${total}: ${step.name} ×${formatWithSeparator(step.held)}`, 'step');
            line(`Transmute · ∞ · catalyst: ${step.catalyst?.label || 'none'}`, 'setup');
            if (step.catalyst?.buyHrid) {
                const name = catalystName({ hrid: step.catalyst.buyHrid });
                const count = step.buyCount ? ` buy ~${formatWithSeparator(step.buyCount)}` : ' buy some';
                const buy = line(`Best catalyst is ${name} — you hold none;${count} `, 'buy', WARN_COLOR);
                const link = document.createElement('a');
                link.href = '#';
                link.textContent = 'Open market';
                link.dataset.role = 'market';
                link.style.color = GAME_COLORS.text;
                link.style.textDecoration = 'underline';
                link.addEventListener('click', (event) => {
                    event.preventDefault();
                    navigateToMarketplace(step.catalyst.buyHrid);
                });
                buy.appendChild(link);
            }
            // Always drawn, with room for two lines, so a message appearing (the protection's lock text above all)
            // never moves the buttons between the two presses of a confirmation
            const status = line(
                this.message || step.problem || '',
                'status',
                this.message ? WARN_COLOR : GAME_COLORS.textDim
            );
            status.style.minHeight = STATUS_MIN_HEIGHT;
            const slots = readQueueSlots();
            line(slots ? `queue slots: ${slots.used} of ${slots.total} used` : 'queue slots: unknown', 'slots');
        } else if (this.message) {
            line(this.message, 'status');
        }
        if (this.queued.length && !step) {
            line(`Queued: ${this.queued.map((item) => item.name + item.note).join(', ')}`, 'queued', GAME_COLORS.good);
        }
        for (const item of this.skipped) {
            line(`Skipped ${item.name}: ${item.reason}`, 'skipped', GAME_COLORS.textDim);
        }
        body.replaceChildren(...lines);

        const buttons = panel.querySelector('[data-role="buttons"]');
        buttons.querySelector('[data-role="queue"]').hidden = !step;
        buttons.querySelector('[data-role="queue"]').disabled = !step || this.waiting;
        buttons.querySelector('[data-role="skip"]').hidden = !step;
        buttons.querySelector('[data-role="stop"]').textContent = step ? 'Stop' : 'Close';
    }

    /** @private */
    _ensurePanel() {
        let panel = document.getElementById(PANEL_ID);
        if (panel) return panel;
        panel = document.createElement('div');
        panel.id = PANEL_ID;
        Object.assign(panel.style, {
            position: 'fixed',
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
        const handle = document.createElement('div');
        handle.dataset.role = 'handle';
        handle.textContent = `Queue transmutes${this.tabName ? ` — ${this.tabName}` : ''}`;
        Object.assign(handle.style, { fontWeight: '600', cursor: 'move', touchAction: 'none' });
        panel.appendChild(handle);
        const body = document.createElement('div');
        body.dataset.role = 'body';
        panel.appendChild(body);
        const buttons = document.createElement('div');
        buttons.dataset.role = 'buttons';
        Object.assign(buttons.style, { display: 'flex', gap: '6px', flexWrap: 'wrap' });
        const add = (text, role, variant, onClick) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.dataset.role = role;
            styleGameButton(button, variant, true);
            button.addEventListener('click', onClick);
            buttons.appendChild(button);
        };
        add('Queue it', 'queue', 'primary', () => this.queueIt());
        add('Skip', 'skip', 'quiet', () => this.skip());
        add('Stop', 'stop', 'quiet', () => this.stop());
        panel.appendChild(buttons);
        markToolashaSurface(panel, 'panel');
        document.body.appendChild(panel);
        // Centered under the header at first; left/top in pixels so a drag moves it from where it is drawn
        const width = panel.getBoundingClientRect().width || 0;
        panel.style.left = `${Math.max(8, Math.round(((window.innerWidth || 0) - width) / 2))}px`;
        registerFloatingPanel(panel);
        const detach = makeDraggable(panel, handle);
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

const transmuteQueueWalk = new TransmuteQueueWalk();

export default transmuteQueueWalk;
