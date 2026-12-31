/**
 * Alchemy queue walk (the file keeps its old name).
 *
 * Started from a custom inventory tab's "Queue alchemy" button. It takes the tab's items one at a time, most
 * profitable first or in tab order (the panel's Order control, `orderWalkSteps`), and for each picks the best alchemy action (the highest profit per hour of Coinify, Decompose and
 * Transmute, ranked as the item tooltip's Profits section ranks them), opens that tab on the item, sets Repeat to ∞
 * (an item that transmutes back into itself keeps going until the stack is gone) and puts the best held catalyst
 * for that action in the slot. When every action loses money the step says so and Skip is the highlighted button.
 * An action whose outputs real buyers would pay for goes before a richer one nobody would (`alchemy-buyers.js`); a
 * step with only the second kind goes last and says what buyers pay.
 * The player then presses Queue it, which is one press of the game's own Add Queue button, or Skip.
 *
 * **One user press is one game action.** Opening the panel, typing ∞ and choosing the catalyst are client state.
 * The only thing that reaches the server is Add Queue, pressed once per Queue it through the game's React handler
 * (`clickThroughReact(button, { reactFirst: true })`) on the live host button, found again at press time, on the
 * next task after the player's own click. The walk moves on only when the server answers with a new transmute row
 * for the step's item and action (`actions_updated`), so a press the game ignores is reported, never assumed. A press of the
 * game's own Add Queue counts the same. The next item opens only when the player presses Next.
 *
 * The best catalyst is the alchemy panel's own rule (`computeCatalystAnswer` and `rankCatalystOptions`, as the
 * catalyst picker's mark draws it); a best catalyst the player does not hold is named with a rough count to buy,
 * and the best one they do hold goes in the slot meanwhile. When no catalyst is the best choice (on complete figures)
 * and the slot holds one, the button is "Take catalyst out", a press of its own like "Put catalyst in".
 *
 * A catalyst can be one step's input and another step's catalyst. Rows run in order and every one is ∞, so a step
 * that needs a catalyst goes before the step that uses it up (`catalystSafeOrder`); the moved step says so. Where
 * order cannot do that (a cycle, or a best catalyst that changed once the steps were set), Queue it on the consuming
 * step takes a second press.
 *
 * The order is worked out when the walk starts, once more if the expected-value calculator finishes after that, and
 * when the player changes the panel's control (a change from Settings or sync applies to the next walk). Later price, stack or catalyst changes refresh the step's figures but move
 * nothing. A reorder never moves the step on screen.
 *
 * The walk lives in memory: a reload ends it, a character switch ends it, and Stop ends it.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import marketAPI from '../../api/marketplace.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import alchemyActionProtection from './alchemy-action-protection.js';
import { isHeldKey } from './held-key.js';
import {
    computeCatalystAnswer,
    rankCatalystOptions,
    ownedCatalystCount,
    catalystName,
    requestExpectedValue,
    PRIME_CATALYST,
    TYPE_CATALYSTS,
} from './alchemy-catalyst-mark.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import {
    ALCHEMY_PANEL_SELECTOR,
    canRemoveCatalyst,
    findAddQueueButton,
    isDisabledButton,
    readTransmuteSetup,
    removeCatalyst,
    selectCatalyst,
    setRepeatInfinite,
} from './transmute-queue-game.js';
import { navigateToAlchemyItem } from '../../utils/item-navigation.js';
import { selectAlchemyTab } from '../../utils/alchemy-navigation.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import { readQueueSlots } from '../../utils/queue-slots.js';
import { resolveLoadoutContext } from '../../utils/action-context.js';
import { pickedPanelContext } from '../actions/panel-loadout-context.js';
import { runningAction } from '../../utils/combat-actions.js';
import { SKILLING_SPECIAL_STATS, talismanStat } from '../../utils/talisman-bonuses.js';
import {
    ALCHEMY_ACTION_TYPES,
    alchemyActionHrid,
    classifyTransmuteEntries,
    heldCounts,
    alchemyActionBlock,
    availableAlchemyActions,
    orderByAlchemyPick,
    rankAlchemyActions as rankPick,
} from '../../utils/transmute-queue-items.js';
import { alchemyReturns, meanCount, planExtraRows, playRow, roundAbout } from '../../utils/alchemy-requeue.js';
import { consumablesPanel } from '../../utils/bundle-bridge.js';
import { BUYERS_TITLE, buyersText, saleBuyers } from '../../utils/alchemy-buyers.js';
import { pricesMoved } from '../../utils/price-change.js';
import { getItemPrices } from '../../utils/market-data.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { showToast } from '../../utils/toast.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { makeDraggable } from '../../utils/floating-panel.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { registerFloatingPanel, unregisterFloatingPanel } from '../../utils/panel-z-index.js';
import { restoreGeometry, saveGeometry, saveCollapsed, wasCollapsed } from '../../utils/panel-geometry.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
const GEOMETRY_KEY = 'transmute-queue-walk';
const PANEL_ID = 'mwi-transmute-queue-walk';
/** The remembered order: 'profit' or 'tab' */
export const ORDER_SETTING = 'inventoryTabs_alchemyQueueOrder';
const ORDER_OPTIONS = [
    ['profit', 'Most profit first, real buyers ahead'],
    ['tab', 'Tab order'],
];
/** Whether free queue slots are filled with what is expected to come back */
export const REPEAT_SETTING = 'inventoryTabs_alchemyQueueRepeat';
/** The third choice, offered only by a walk started with the order of its entries to keep */
const GIVEN_OPTION = ['given', 'Given order'];
/** How long after Queue it the game has to answer with a new row before the press is called ignored */
export const ACCEPT_TIMEOUT_MS = 4000;
/** How often the panel is read while a step is set up and waiting */
const SETUP_TICK_MS = 250;
/** How long after a step opens the walk may put the panel right; after that the player is in charge of it */
const ASSERT_WINDOW_MS = 8000;
/** The amber the talisman advisor marks with: something for the player to act on */
/** How often a missing alchemy panel is asked for again inside a step's window */
const REOPEN_EVERY_MS = 2000;
/** How long Queue it waits for the game to show a catalyst the walk just put in the slot */
const CATALYST_WAIT_MS = 1500;
const CATALYST_POLL_MS = 100;
/** Items that can be another step's catalyst */
const CATALYST_HRIDS = new Set([...Object.values(TYPE_CATALYSTS), PRIME_CATALYST]);
/** What the panel says when a new queue row cannot be told from another tab's */
const UNSURE_TEXT = (step) =>
    `The queue has a new ${actionLabel(step.action)} row for ${step.name} that this walk cannot tell from another ` +
    "tab's, so it is not counted as queued and Queue it will not press again. Check the queue, then Skip.";
const DID_NOT_OPEN = 'Alchemy did not open — press Open Alchemy again.';

/** Whose catalysts the Consumables panel's buy walk holds, so this walk can take back only its own */
const BUY_OWNER = 'alchemy-queue';
const WARN_COLOR = '#f5c542';
/**
 * A protected item's Queue it is two presses, as in the alchemy action protection: the first arms, the second, at any
 * speed within this long, queues.
 */
export const PROTECT_CONFIRM_MS = 6000;
/** The status line's reserved height: two lines at the panel's line height */
const STATUS_MIN_HEIGHT = '2.8em';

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
    // Whole actions only: a stack short of one action's bulk runs none and uses no catalyst
    const attempts = Math.floor(held / perAction + 1e-9);
    return Math.max(0, Math.ceil(attempts * successRate * (1 - kept) - 1e-9));
}

/**
 * The catalyst a step puts in the slot, by the alchemy panel's own ranking.
 *
 * @param {{options: Array, skipped: string[], missingOutput: boolean, missingTea: boolean}|null} answer
 * @param {(hrid: string) => number} owned - Held count of a catalyst
 * @returns {{pick: string|null, best: string|null, label: string, buyHrid: string|null, noneUnsure: string}} `pick`
 *   goes in the slot (null: none); `buyHrid` is a best catalyst the player holds none of; `noneUnsure` is why a null
 *   pick cannot be called the best choice (the figures failed or are incomplete), '' when they are complete
 */
export function chooseCatalyst(answer, owned) {
    const nameOf = (hrid) => (hrid ? catalystName({ hrid }) : 'none');
    if (!answer) {
        const noneUnsure = 'the catalyst figures are not loaded';
        return { pick: null, best: null, label: 'none (prices not loaded)', buyHrid: null, noneUnsure };
    }
    const { state, ranked, best } = rankCatalystOptions(answer.options);
    const partial = answer.skipped.length > 0 || answer.missingOutput || answer.missingTea;
    const qualifier = partial ? 'best by known prices' : 'best';
    if (state === 'none') {
        const noneUnsure = 'there are no prices to compare';
        return { pick: null, best: null, label: 'none (no prices to compare)', buyHrid: null, noneUnsure };
    }
    const noneUnsure = partial ? 'some prices are missing' : '';
    if (state === 'allTie') {
        return { pick: null, best: null, label: 'none (no catalyst changes profit)', buyHrid: null, noneUnsure };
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
            noneUnsure,
        };
    }
    const top = best[0];
    if (!top.hrid || owned(top.hrid) > 0) {
        const label = `${nameOf(top.hrid)} (${qualifier})`;
        return { pick: top.hrid, best: top.hrid, label, buyHrid: null, noneUnsure };
    }
    const fallback = heldOption(ranked) || null;
    return {
        pick: fallback?.hrid ?? null,
        best: top.hrid,
        label: `${nameOf(fallback?.hrid ?? null)} (best held)`,
        buyHrid: top.hrid,
        noneUnsure,
    };
}

/**
 * The catalysts to buy before a walk: each best-but-unheld catalyst summed over every step that wants it, less what
 * is held now. A row queued without its catalyst never picks one up later, so these are bought first.
 *
 * @param {Array<{hrid: string, count: number}>} wants - One entry per step whose best catalyst is not held
 * @param {(hrid: string) => number} owned - Held count of a catalyst
 * @param {(hrid: string) => number|null} askOf - What one costs to buy now, null when nobody sells it
 * @returns {Array<{hrid: string, count: number, ask: number|null, cost: number|null}>} Short ones only, in the order
 *   first wanted; `ask` and `cost` are null for a catalyst with no seller
 */
export function planCatalystBuys(wants, owned, askOf) {
    const sums = new Map();
    for (const { hrid, count } of wants) sums.set(hrid, (sums.get(hrid) || 0) + (count > 0 ? count : 1));
    const plan = [];
    for (const [hrid, sum] of sums) {
        const short = Math.max(0, sum - (owned(hrid) || 0));
        if (short <= 0) continue;
        const ask = askOf(hrid);
        const priced = Number.isFinite(ask) && ask > 0;
        plan.push({ hrid, count: short, ask: priced ? ask : null, cost: priced ? short * ask : null });
    }
    return plan;
}

/** @param {string} type @returns {string} */
const actionLabel = (type) => type.charAt(0).toUpperCase() + type.slice(1);

/**
 * {@link rankPick} with this bundle's calculator: the pick the walk queues.
 * @param {string} hrid - A base item
 * @param {Array<string>} candidates - The actions the walk may use for it
 * @param {Object|null} [buyers] - From `saleBuyers`, shared by a pass over many items
 * @param {{action: string, backed: boolean}|null} [current] - The pick already shown, which small moves do not change
 * @returns {Object|null}
 */
export function rankAlchemyActions(hrid, candidates, buyers = saleBuyers(), current = null) {
    return rankPick(hrid, candidates, alchemyProfitCalculator, 0, buyers, current);
}

/**
 * {@link orderByAlchemyPick} with the walk's own pick.
 * @param {Array<{hrid: string, actions: string[], tabIndex: number}>} steps
 * @param {'profit'|'tab'|'given'} order
 * @param {Array} [all] - Every step of the walk
 * @returns {Array} A new array of the same steps
 */
export function orderWalkSteps(steps, order, all = steps) {
    const buyers = saleBuyers();
    return orderByAlchemyPick(steps, order, all, (step) => rankAlchemyActions(step.hrid, step.actions, buyers));
}

/**
 * Put every step that needs a catalyst ahead of the step that uses that catalyst up as its input, moving as little as
 * possible: the steps keep their order, and only a consuming step is held back until the last step needing it has
 * gone. In a cycle no order works, so the first step of the cycle goes as it is.
 *
 * @template T
 * @param {Array<T>} steps - In the chosen order
 * @param {(step: T) => {input?: string|null, catalyst?: string|null}} rolesOf - The item the step uses up and the
 *   catalyst it uses; both absent for a step that will not be queued
 * @returns {{steps: Array<T>, movedAfter: Map<T, Array<T>>}} `movedAfter`: each held-back step, with the steps it
 *   now follows and did not before
 */
export function catalystSafeOrder(steps, rolesOf) {
    const roles = new Map(steps.map((step) => [step, rolesOf(step)]));
    const needers = new Map(
        steps.map((step) => {
            const input = roles.get(step).input;
            const list = input ? steps.filter((other) => other !== step && roles.get(other).catalyst === input) : [];
            return [step, list];
        })
    );
    const remaining = [...steps];
    const waitingOn = (step) => needers.get(step).filter((other) => remaining.includes(other));
    // Whether `to` has to wait, directly or through others, for `from`
    const mustFollow = (to, from, seen = new Set()) =>
        waitingOn(to).some((other) => {
            if (other === from) return true;
            if (seen.has(other)) return false;
            seen.add(other);
            return mustFollow(other, from, seen);
        });
    const ordered = [];
    while (remaining.length) {
        // The first step that waits for nothing, or only for steps that wait for it in turn (a cycle)
        const next = remaining.find((step) => waitingOn(step).every((other) => mustFollow(other, step)));
        ordered.push(next);
        remaining.splice(remaining.indexOf(next), 1);
    }
    const movedAfter = new Map();
    for (const step of steps) {
        const after = needers
            .get(step)
            .filter(
                (other) => steps.indexOf(other) > steps.indexOf(step) && ordered.indexOf(other) < ordered.indexOf(step)
            );
        if (after.length) movedAfter.set(step, after);
    }
    return { steps: ordered, movedAfter };
}

/** "A (step 2), B (step 4) and 2 more" @param {Array<string>} names @returns {string} */
const shortList = (names) =>
    names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');

/** The order the player chose @returns {'profit'|'tab'} */
const chosenOrder = () => (config.getSettingValue(ORDER_SETTING, 'profit') === 'tab' ? 'tab' : 'profit');

/**
 * The gear and teas a row this walk queues will carry: what the alchemy panel's Loadout picker shows, which is what
 * Add Queue sends, else the skill's default. Never what a running action wears now.
 * @returns {{equipment: Map, drinks: Array}}
 */
function plannedContext() {
    const type = '/action_types/alchemy';
    const panel = document.querySelector(ALCHEMY_PANEL_SELECTOR);
    return pickedPanelContext(panel, type)?.context ?? resolveLoadoutContext(type, null);
}

/** How many of the items expected back the line under the buttons names */
const COMING_NAMES = 3;

/** A step's name, with its round when it is not the item's first */
const stepName = (step) => (step.round > 1 ? `${step.name}, round ${step.round}` : step.name);

/** A compact game button is 24px tall: give a finger 28 @param {HTMLElement} button */
function fingerSize(button) {
    if (hasCoarsePointer()) Object.assign(button.style, { minHeight: '28px', minWidth: '28px' });
}

/**
 * Give a walk button another look. `styleGameButton` adds its hover listeners every call, so only the colors it
 * sets are redone here (the listeners read `_restBg` and `_hoverBg` at event time).
 * @param {HTMLElement} button
 * @param {'primary'|'quiet'} variant
 */
function restyle(button, variant) {
    const scratch = styleGameButton(document.createElement('button'), variant, true);
    button._restBg = scratch._restBg;
    button._hoverBg = scratch._hoverBg;
    button.style.background = scratch._restBg;
    button.dataset.variant = variant;
}

/** The queue line of a step or a pause @param {{used: number, total: number}|null} slots */
const slotsText = (slots) => (slots ? `Queue slots: ${slots.used} of ${slots.total} used` : 'Queue slots: unknown');

class TransmuteQueueWalk {
    constructor() {
        this.active = false;
        this.timers = createTimerRegistry();
        this.unsubscribers = [];
        this.panelCleanup = null;
        /** The panel folded to its step line; kept across walks and saved with the panel's geometry */
        this.collapsed = false;
        this._reset();
    }

    /** @private */
    _reset() {
        this.tabName = '';
        /** 'profit', 'tab' or 'given', read at start and changed only by the panel's control */
        this.order = 'profit';
        /** Whether this walk was started with an order to keep */
        this.hasGivenOrder = false;
        this.allows = null;
        this.characterId = null;
        this.steps = [];
        this.index = 0;
        this.skipped = [];
        /** Items that would be steps but that another tab shows: {name, tabName} */
        this.elsewhere = [];
        /** Whether the names of the items not in the inventory are unfolded */
        this.missingOpen = false;
        /** "Queue again what comes back", read at start and changed only by the panel's tick */
        this.repeat = false;
        /** Every item the walk was started with that has an alchemy action, held or not: {hrid, name, actions} */
        this.marked = [];
        /** Items the player pressed Skip on: they get no further round */
        this.declined = new Set();
        /** Expected marked items left after the last step, null when it cannot be said */
        this.leftAfter = null;
        /** Whether the queue has no room for every step left, so `leftAfter` is after the last one that fits */
        this.queueShort = false;
        /** Marked items not held that are expected to come back: hrid to count */
        this.comingBack = new Map();
        this.queued = [];
        this.queuedBefore = new Set();
        this.armed = null;
        this.waiting = false;
        /** What the main button was last drawn to do: 'queue', 'put' or 'take' */
        this.primary = 'queue';
        /** Between steps: what just happened to the last item, until the player presses Next; null on a step */
        this.pause = null;
        this.pauseHeight = 0;
        this.message = '';
        this.ending = null;
        /** The optional first step, 'buy catalysts': {items, phase: 'offer'|'buying'}, null once left */
        this.buy = null;
    }

    /** Whether the item has left the tab the walk was started on, where the starter can tell. @private */
    _left(hrid) {
        return Boolean(this.allows && !this.allows(hrid));
    }

    /** The queue's rows from the character data, else the game's header. @private */
    _slots() {
        return readQueueSlots(undefined, {
            characterData: dataManager.characterData,
            actions: dataManager.getCurrentActions?.() || null,
        });
    }

    /** The step on screen, or null */
    currentStep() {
        return this.active && !this.buy && !this.pause ? this.steps[this.index] || null : null;
    }

    /**
     * Start a walk over a tab's items.
     * @param {{tabName: string, entries: Array<string>, order?: 'given'}} params - `order: 'given'`: this walk queues
     *   the items in the order of `entries`, leaving the saved order choice as it is; the panel's Order control shows
     *   it and can switch away. A catalyst still in use is queued after its users all the same. Any other value is
     *   ignored. `elsewhere`: this tab's entries that another tab shows instead ({entry, tabName}), only named.
     * @returns {{started: boolean, shown?: boolean, message: string}} `shown`: the walk's panel says why it did not
     *   start, so the caller need not
     */
    start({ tabName = '', entries = [], order, elsewhere = [], allows = null } = {}) {
        if (this.active) return { started: false, message: 'An alchemy walk is already running.' };
        if (craftingPlanWalk?.active) {
            return { started: false, message: 'Finish or stop the crafting walk first.' };
        }
        // The custom tabs' walks mark their controls; read from the page, since they import this module
        const tabWalk = document.querySelector('#mwi-open-loot-walk[data-active="true"]');
        if (tabWalk) {
            const name = tabWalk.dataset.kind === 'books' ? 'Read books' : 'Open loot';
            return { started: false, message: `Stop the ${name} walk first.` };
        }
        this._removePanel();
        this._reset();
        this.tabName = tabName;
        this.allows = allows;
        this.hasGivenOrder = order === 'given';
        this.order = this.hasGivenOrder ? 'given' : chosenOrder();
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;

        const { items, skipped } = classifyTransmuteEntries(entries);
        this.skipped = [...skipped];
        this.repeat = config.getSettingValue(REPEAT_SETTING, true) !== false;
        this.marked = this._markedItems(items, skipped);
        this.elsewhere = this._shownElsewhere(elsewhere);
        for (const [tabIndex, item] of items.entries()) {
            // An action the character's level cannot run is not offered; the item is skipped when none is left
            const reasons = [];
            const actions = [];
            for (const type of item.actions) {
                const blocked = this._actionBlock(type, item.hrid);
                if (blocked) reasons.push(blocked);
                else actions.push(type);
            }
            if (actions.length === 0) this.skipped.push({ hrid: item.hrid, name: item.name, reason: reasons[0] });
            else this.steps.push({ ...item, actions, tabIndex, status: 'pending' });
        }
        // Essence and crate drops price only once the expected-value calculator has run; when it has, this walk's
        // ranking is worked out again
        this.runId = (this.runId || 0) + 1;
        const runId = this.runId;
        this._afterExpectedValue(runId);

        if (this.steps.length === 0) {
            this.ending = 'empty';
            this.message = `Nothing in ${tabName || 'this tab'} can be queued for alchemy now.`;
            this._render();
            return { started: false, shown: true, message: this.message };
        }

        this.active = true;
        this._listen();
        this._orderFrom(0);
        this._requeue(0);
        this.buy = this._planBuy();
        if (this.buy) this._render();
        else this._beginStep(0);
        return { started: true, message: '' };
    }

    /**
     * The items the walk was started with that could take a row: the ones it can queue now, and the ones none of
     * which is held, which may come back.
     * @private
     */
    _markedItems(items, skipped) {
        const usable = (hrid, actions) => actions.filter((type) => !this._actionBlock(type, hrid));
        const away = skipped
            .filter((item) => item.code === 'missing')
            .map((item) => ({ ...item, actions: availableAlchemyActions(dataManager.getItemDetails?.(item.hrid)) }));
        return [...items, ...away]
            .map(({ hrid, name, actions }) => ({ hrid, name, actions: usable(hrid, actions) }))
            .filter((item) => item.actions.length > 0);
    }

    /**
     * Of the entries another tab shows, those that would have been steps here: held, with an action that can run.
     * @private
     */
    _shownElsewhere(elsewhere) {
        const tabOf = new Map(elsewhere.map(({ entry, tabName }) => [entry, tabName]));
        return [...tabOf].flatMap(([entry, tabName]) =>
            classifyTransmuteEntries([entry])
                .items.filter((item) => item.actions.some((type) => !this._actionBlock(type, item.hrid)))
                .map((item) => ({ name: item.name, tabName }))
        );
    }

    /**
     * What a row of this action on this item is expected to do, by the profit calculator's success chance and bulk
     * count under the live setup. Null when the calculator cannot say.
     * @private
     */
    _rate(hrid, action, catalyst, cache, row = null) {
        // A row in the queue runs on its own loadout; one still to be queued on the one it will be queued with
        const running = row && runningAction(dataManager.getCurrentActions?.() || [])?.id === row.id;
        const setup = row ? `row:${row.characterLoadoutID}:${Boolean(running)}` : 'planned';
        const id = `${hrid}|${action}|${catalyst}|${setup}`;
        if (cache.has(id)) return cache.get(id);
        const details = dataManager.getItemDetails?.(hrid);
        let bulk = Number(details?.alchemyDetail?.bulkMultiplier) || 1;
        // Coinify hands nothing back, so how often it succeeds does not matter here
        let successRate = 0;
        if (action !== 'coinify') {
            const key = !catalyst ? 'none' : catalyst === PRIME_CATALYST ? 'prime' : 'typeSpecific';
            let terms = null;
            try {
                const context = row
                    ? resolveLoadoutContext('/action_types/alchemy', row.characterLoadoutID, { running })
                    : plannedContext();
                terms = this._attemptTerms(hrid, action, key, context);
            } catch (error) {
                console.error('[TransmuteQueueWalk] Expected returns failed:', error);
            }
            successRate = terms?.successRate;
            bulk = terms?.bulkMultiplier || bulk;
        }
        const rate =
            action === 'coinify' || successRate > 0
                ? { successRate, bulk, returns: alchemyReturns(action, details, bulk) }
                : null;
        cache.set(id, rate);
        return rate;
    }

    /**
     * The alchemy rows the queue holds, in running order. Rows of other skills and enhanced inputs are left out.
     * @private
     */
    _queuedRows(cache) {
        const types = new Map(ALCHEMY_ACTION_TYPES.map((type) => [alchemyActionHrid(type), type]));
        return (dataManager.getCurrentActions?.() || [])
            .filter((row) => row && !row.isDone && !row.partyID && types.has(row.actionHrid))
            .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
            .flatMap((row) => {
                const { itemHrid, level } = parseItemHash(row.primaryItemHash);
                if (!itemHrid || level > 0) return [];
                const catalyst = row.secondaryItemHash ? parseItemHash(row.secondaryItemHash).itemHrid : null;
                const rate = this._rate(itemHrid, types.get(row.actionHrid), catalyst, cache, row);
                const limit = row.hasMaxCount ? Math.max(0, row.maxCount - (row.currentCount || 0)) : undefined;
                return [{ input: itemHrid, rate, limit }];
            });
    }

    /** The steps still to be queued that the game would take now, in order. @private */
    _plannedSteps() {
        // The step on screen still takes a row, even beside one of its item added by hand
        const current = this.currentStep();
        return this.steps.filter((step) => {
            if (step.status !== 'pending' || this._left(step.hrid)) return false;
            const held = heldCounts(step.hrid).plain;
            if (held <= 0 || this._belowBulk({ ...step, held })) return false;
            return step === current || !this._alreadyQueued(step);
        });
    }

    /**
     * Play the queue's rows, then the walk's, on the stacks held now.
     * @returns {{stock: Map<string, number>, known: boolean}} `known`: every row had a rate
     * @private
     */
    _play(cache) {
        const rows = this._queuedRows(cache);
        // The walk ends when the queue is full, so the steps past that never run
        const planned = this._plannedSteps();
        const slots = this._slots();
        this.queueShort = Boolean(slots) && planned.length > slots.free;
        for (const step of this.queueShort ? planned.slice(0, slots.free) : planned) {
            if (!step.action) this._chooseCatalyst(step);
            const rate = this._rate(step.hrid, step.action, step.catalyst?.pick ?? null, cache);
            rows.push({ input: step.hrid, rate, step });
        }
        const inputs = [...this.marked.map((item) => item.hrid), ...rows.map((row) => row.input)];
        const stock = new Map(inputs.map((hrid) => [hrid, heldCounts(hrid).plain]));
        for (const row of rows) {
            if (row.step?.extra) row.step.expected = stock.get(row.input) || 0;
            playRow(stock, row);
        }
        return { stock, known: rows.every((row) => row.rate) };
    }

    /**
     * Plan the further rounds again for what is queued and left to queue now. Steps before `from` stay as they are,
     * so the step on screen never moves; later ones not queued yet are replaced.
     * @param {number} from
     * @returns {boolean} Whether anything the panel says changed
     * @private
     */
    _requeue(from) {
        if (!this.active) return false;
        const shown = () =>
            JSON.stringify([
                this.steps.map((step) => [step.hrid, step.extra ? roundAbout(step.expected) : null]),
                this.leftAfter === null ? null : roundAbout(this.leftAfter),
                [...this.comingBack].map(([hrid, count]) => [hrid, roundAbout(count)]),
            ]);
        const before = shown();
        const count = this.steps.length;
        this.steps = this.steps.filter((step, index) => index < from || !step.extra || step.status !== 'pending');
        let changed = this.steps.length !== count;
        this.leftAfter = null;
        this.comingBack = new Map();
        const cache = new Map();
        if (this.repeat) {
            changed = this._addRounds(cache) || changed;
        }
        // Only when the further rounds changed: a step that uses up a catalyst is held back behind them too
        if (changed) {
            const rest = this.steps.slice(from).sort((a, b) => a.sortIndex - b.sortIndex);
            this._placeSafely(from, rest);
        }
        if (this.repeat) {
            const { stock, known } = this._play(cache);
            if (known) {
                this.leftAfter = this.marked.reduce((sum, item) => sum + (stock.get(item.hrid) || 0), 0);
                for (const { hrid } of this.marked) {
                    if (heldCounts(hrid).plain <= 0 && stock.get(hrid) >= 1) this.comingBack.set(hrid, stock.get(hrid));
                }
            }
        }
        return shown() !== before;
    }

    /** Fill the free queue slots with further rounds. @returns {boolean} Whether any was added @private */
    _addRounds(cache) {
        const slots = this._slots();
        if (!slots) return false;
        const planned = this._plannedSteps().length;
        const { stock } = this._play(cache);
        const probes = new Map();
        const probe = (hrid) => {
            if (!probes.has(hrid)) {
                const item = this.marked.find((entry) => entry.hrid === hrid);
                const step = { ...item, held: heldCounts(hrid).plain };
                this._chooseCatalyst(step);
                probes.set(hrid, step);
            }
            return probes.get(hrid);
        };
        // The game refuses a row for an item none of which is held
        const candidates = this.marked
            .map((item) => item.hrid)
            .filter((hrid) => {
                const held = heldCounts(hrid).plain;
                return held > 0 && !this.declined.has(hrid) && !this._left(hrid) && !this._belowBulk({ hrid, held });
            });
        const rows = planExtraRows({
            stock,
            candidates,
            rateOf: (hrid) => this._rate(hrid, probe(hrid).action, probe(hrid).catalyst?.pick ?? null, cache),
            slots: slots.free - planned,
        });
        rows.forEach(({ hrid, expected }, index) => {
            const earlier = this.steps.filter((step) => step.hrid === hrid && step.extra).length;
            const first = this.steps.some((step) => step.hrid === hrid && !step.extra);
            this.steps.push({
                ...probe(hrid),
                extra: true,
                expected,
                round: 1 + earlier + (first ? 1 : 0),
                status: 'pending',
                tabIndex: this.marked.length + index,
                // After every first round; `_placeSafely` keeps this order but for catalysts
                sortIndex: 1e6 + index,
            });
        });
        return rows.length > 0;
    }

    /** The player's tick. Only steps not queued yet and not on screen come or go. @private */
    _setRepeat(on) {
        this.repeat = on;
        config.setSettingValue(REPEAT_SETTING, on);
        if (!this.active) return;
        if (this.buy) {
            this._replanBuy({ mayLeave: true });
            return;
        }
        this._requeue(this.index + 1);
        this._renderAfterPlan();
    }

    /** Redraw, ending the walk when the step a pause was naming is gone. @private */
    _renderAfterPlan() {
        const step = this.currentStep();
        if (step) step.needers = this._laterNeeders(step);
        if (this.active && this.pause && !this.steps[this.index + 1]) this._beginStep(this.index + 1);
        else this._render();
    }

    /** What the walk left out: a skipped row whose item has a step after all is not. @private */
    _leftOut() {
        return this.skipped.filter(
            (item) => item.code !== 'missing' || !this.steps.some((step) => step.hrid === item.hrid)
        );
    }

    /**
     * Put the steps from `from` onwards in the chosen order; the ones before it stay where they are.
     * @param {number} from
     * @private
     */
    _orderFrom(from) {
        // Further rounds are planned after the order, so they are taken out and worked out again by `_requeue`
        this.steps = this.steps.filter((step, index) => index < from || !step.extra || step.status !== 'pending');
        const sorted = orderWalkSteps(this.steps.slice(from), this.order, this.steps);
        sorted.forEach((step, index) => (step.sortIndex = index));
        this._placeSafely(from, sorted);
    }

    /**
     * Apply the catalyst rule again to the order already chosen, without ranking anything again: which steps need
     * which catalyst changes as catalysts are bought.
     * @private
     */
    _resafe() {
        this._placeSafely(
            0,
            [...this.steps].sort((a, b) => a.sortIndex - b.sortIndex)
        );
    }

    /**
     * Put `sorted` after the first `from` steps, holding back any step that uses up what another of them needs. A step
     * moved earlier behind one of those first steps keeps saying so while that step still wants the catalyst.
     * @param {number} from
     * @param {Array<Object>} sorted
     * @private
     */
    _placeSafely(from, sorted) {
        let rest = sorted;
        const placed = this.steps.slice(0, from);
        for (const step of rest) {
            const kept = (step.movedAfter ?? []).filter((name) =>
                placed.some((other) => other.name === name && other.catalyst?.pick === step.hrid)
            );
            if (kept.length) step.movedAfter = kept;
            else delete step.movedAfter;
        }
        // Only a walk holding a catalyst item can have one step use up what another needs
        if (rest.some((step) => CATALYST_HRIDS.has(step.hrid))) {
            const roles = new Map(
                rest.map((step) => [
                    step,
                    this._willQueue(step) ? { input: step.hrid, catalyst: step.catalyst?.pick ?? null } : {},
                ])
            );
            const safe = catalystSafeOrder(rest, (step) => roles.get(step));
            for (const [step, after] of safe.movedAfter) {
                step.movedAfter = [...(step.movedAfter ?? []), ...after.map((other) => other.name)];
            }
            rest = safe.steps;
        }
        this.steps = [...placed, ...rest];
    }

    /**
     * Whether a step not yet opened would be queued as things stand, working out its action and catalyst on the way.
     * The same skips as `_beginStep`.
     * @param {Object} step
     * @returns {boolean}
     * @private
     */
    _willQueue(step) {
        const held = heldCounts(step.hrid).plain;
        if (held <= 0) return false;
        step.held = held;
        if (this._belowBulk(step)) return false;
        this._chooseCatalyst(step);
        return !this._alreadyQueued(step);
    }

    /**
     * The later steps of this walk whose catalyst is the item this step uses up. Steps already queued are ahead of
     * it in the queue and run first, as does every row already there (Add Queue appends), so only later ones count.
     * @param {Object} step - The current step
     * @returns {Array<{hrid: string, label: string}>}
     * @private
     */
    _laterNeeders(step) {
        if (!CATALYST_HRIDS.has(step.hrid)) return [];
        const needers = [];
        this.steps.forEach((other, index) => {
            if (index <= this.index || other.status !== 'pending') return;
            if (this._willQueue(other) && other.catalyst?.pick === step.hrid) {
                needers.push({ hrid: other.hrid, label: `${other.name} (step ${index + 1})` });
            }
        });
        return needers;
    }

    /**
     * The player changed the order (remembered for later walks): only what is left moves, never the current step, and nothing is opened or
     * pressed. In the buy step nothing is current, so every step moves and the offer is worked out again.
     * @private
     */
    _applyOrder(order) {
        if (order === 'given' && this.hasGivenOrder) this.order = 'given';
        else {
            this.order = order === 'tab' ? 'tab' : 'profit';
            config.setSettingValue(ORDER_SETTING, this.order);
        }
        if (!this.active) return;
        if (this.buy) {
            this._orderFrom(0);
            this._replanBuy({ mayLeave: true });
            return;
        }
        this._orderFrom(this.index + 1);
        this._requeue(this.index + 1);
        this._renderAfterPlan();
    }

    /**
     * The catalysts every step will want, worked out ahead of the first step. Null when none is short and buyable.
     * Bounded by the queue rows free now: each step that will be queued takes one, so the steps past that cannot be
     * queued before the walk ends with the queue full, and their catalysts are not offered (`leftOut` counts them). A
     * queue whose size is unknown (character data not loaded, no header) or unlimited is not bounded.
     * @returns {{items: Array, phase: 'offer', leftOut: number, free: number|null}|null}
     * @private
     */
    _planBuy() {
        const wants = [];
        const slots = this._slots();
        const free = slots ? slots.free : null;
        let taken = 0;
        let leftOut = 0;
        for (const step of this.steps) {
            // The stack as it is now: one that was consumed or sold needs fewer catalysts, an empty one none (the walk
            // skips it when it reaches it, as _beginStep does for a step no longer held)
            const held = heldCounts(step.hrid).plain;
            if (held <= 0 || this._left(step.hrid)) continue;
            step.held = held;
            if (this._belowBulk(step)) continue;
            this._chooseCatalyst(step);
            if (this._alreadyQueued(step)) continue;
            // This step needs a row of its own; with none left it is never reached
            if (free !== null && taken >= free) {
                leftOut++;
                continue;
            }
            taken++;
            if (step.catalyst?.best) wants.push({ hrid: step.catalyst.best, count: step.buyCount });
        }
        const items = planCatalystBuys(wants, ownedCatalystCount, (hrid) => {
            const prices = getItemPrices(hrid);
            return prices?.askEstimated ? null : Number(prices?.ask);
        });
        // Only a catalyst somebody sells makes the step worth showing
        if (!items.some((item) => item.ask !== null)) return null;
        return { items, phase: 'offer', leftOut, free };
    }

    /**
     * What stands short now (a catalyst bought, prices arrived): the step moves on when nothing buyable is left. When
     * a step's best action changed, the list is another action's: a buy walk under way is for the old one, so that is
     * dropped and the new list is offered again. Moving on opens Alchemy, so what only prices changed waits for a press.
     * @param {{byPrice?: boolean, mayLeave?: boolean}} [why] - `byPrice`: a price message. `mayLeave`: the player's own
     *   press, or the walk just starting, so moving on is always right
     * @private
     */
    _replanBuy({ byPrice = false, mayLeave = false } = {}) {
        if (!this.buy) return;
        const picks = () =>
            JSON.stringify(
                this.steps
                    .filter((step) => !step.extra)
                    .map((step) => [step.hrid, step.action])
                    .sort()
            );
        const before = picks();
        const read = this._buyList();
        this._requeue(0);
        this._resafe();
        const next = this._planBuy();
        const moved = picks() !== before;
        const { phase, changed: told } = this.buy;
        const waits = byPrice || moved || !this.buy.items.length;
        if (!next && (mayLeave || !waits)) {
            if (moved) this._dropBuys();
            this._leaveBuy();
            return;
        }
        this.buy = { ...(next ?? { items: [], leftOut: 0, free: null }), phase };
        const changed = moved && this._buyList() !== read;
        if (changed) {
            this.buy.phase = 'offer';
            this._dropBuys();
        }
        this.buy.changed = changed || Boolean(told);
        this._render();
    }

    /**
     * Take back what this walk handed the Consumables panel's buy walk, apart from the catalysts still wanted.
     * @param {Array<string>} [wanted]
     * @private
     */
    _dropBuys(wanted = []) {
        try {
            consumablesPanel()?.dropBuyWalk?.(BUY_OWNER, wanted);
        } catch (error) {
            console.error('[TransmuteQueueWalk] Dropping the catalyst buy walk failed:', error);
        }
    }

    /** What the buy step lists, to tell one list from another. @private */
    _buyList() {
        return JSON.stringify(this.buy.items.map(({ hrid, count, ask }) => [hrid, count, ask !== null]));
    }

    /** Leave the buy step for step 1. Not a skipped item. @private */
    _leaveBuy() {
        this.buy = null;
        // Catalysts bought change which steps need which
        this._requeue(0);
        this._resafe();
        this._beginStep(0);
    }

    /**
     * The buy step's Buy: hand the list to the Consumables panel's Buy all walk, one form per catalyst. The list is
     * worked out again first, and one that no longer matches what the player read is shown instead of bought.
     * @private
     */
    _pressBuy() {
        const read = this._buyList();
        this._replanBuy({ mayLeave: true });
        if (!this.buy) return;
        if (this._buyList() !== read) {
            this.buy.changed = true;
            this._render();
            return;
        }
        const queue = this.buy.items
            .filter((item) => item.ask !== null)
            .map(({ hrid, count }) => ({ itemHrid: hrid, count }));
        let started = false;
        try {
            started = consumablesPanel()?.startBuyWalk?.(queue, { owner: BUY_OWNER }) === true;
        } catch (error) {
            console.error('[TransmuteQueueWalk] Starting the catalyst buy walk failed:', error);
        }
        if (!started) {
            showToast('The buy walk is not available here, so the walk goes on without buying catalysts.');
            this._leaveBuy();
            return;
        }
        this.buy.phase = 'buying';
        this.buy.changed = false;
        this._render();
    }

    /**
     * Wait for the expected-value calculator, then, if this walk is still the one, order the steps not yet shown again
     * and re-rank the current step's catalyst. Between steps the item Next names stays.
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
        if (this.runId !== runId || !this.active) return;
        if (this.buy) {
            this._orderFrom(0);
            this._replanBuy({ mayLeave: true });
            return;
        }
        const from = this.index + (this.pause ? 2 : 1);
        this._orderFrom(from);
        this._requeue(from);
        this._refreshCatalyst({ follow: true });
    }

    /** @private */
    _actionBlock(type, hrid) {
        return alchemyActionBlock(type, hrid, alchemyProfitCalculator);
    }

    /** @private */
    _listen() {
        const onActions = (data) => this._onActionsUpdated(data);
        webSocketHook.on('actions_updated', onActions);
        this.unsubscribers.push(() => webSocketHook.off('actions_updated', onActions));
        const onItems = () => this._onItemsUpdated();
        dataManager.on('items_updated', onItems);
        this.unsubscribers.push(() => dataManager.off?.('items_updated', onItems));
        // A buy offer that comes or goes moves which action has real buyers, with no figure moving
        const onPrices = (change) => {
            if (!pricesMoved(change)) return;
            if (this.buy) this._replanBuy({ byPrice: true });
            else this._refreshCatalyst({ byPrice: true });
        };
        marketAPI.on(onPrices);
        this.unsubscribers.push(() => marketAPI.off(onPrices));
        const onSwitch = () => this._end('switched');
        dataManager.on('character_switching', onSwitch);
        this.unsubscribers.push(() => dataManager.off?.('character_switching', onSwitch));
    }

    /**
     * Whether the queue already holds a row of this step's action on this item (queued by hand, or by an earlier
     * walk). Read from the data manager's live queue, so a row the player added mid-walk counts and one that has finished does not.
     * @param {Object} step
     * @returns {boolean}
     * @private
     */
    _alreadyQueued(step) {
        // A further round is a second row of the same item on purpose
        if (step.extra) return false;
        // The data manager's queue is the live one; characterData.characterActions is the login snapshot and never updates
        const rows = dataManager.getCurrentActions?.() || [];
        const action = alchemyActionHrid(step.action);
        return rows.some(
            (row) => row?.actionHrid === action && parseItemHash(row.primaryItemHash).itemHrid === step.hrid
        );
    }

    /** Ids of the alchemy rows the queue holds now, whichever action. @private */
    _alchemyIds() {
        const hrids = ALCHEMY_ACTION_TYPES.map(alchemyActionHrid);
        return new Set(
            (dataManager.getCurrentActions?.() || [])
                .filter((row) => hrids.includes(row?.actionHrid))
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
        this.pause = null;
        this.index = index;
        this.waiting = false;
        this.message = '';
        this.armed = null;
        const step = this.steps[index];
        if (!step) {
            this._end('done');
            return;
        }
        if (this._left(step.hrid)) {
            this._skip(step, 'no longer in this tab');
            return;
        }
        const held = heldCounts(step.hrid).plain;
        if (held <= 0) {
            this._skip(step, step.extra ? 'none left to queue again' : 'no longer in the inventory');
            return;
        }
        step.held = held;
        if (this._belowBulk(step)) {
            this._skip(step, 'fewer copies than one action takes');
            return;
        }
        const slots = this._slots();
        if (slots && slots.free <= 0) {
            this._end('full');
            return;
        }

        this._chooseAgain(step);
        if (this._alreadyQueued(step)) {
            this._skip(step, 'already queued');
            return;
        }
        this.queuedBefore = this._alchemyIds();
        step.needers = this._laterNeeders(step);
        this._openStep(step);
        this._render();
        this.timers.scheduleTimeout(() => this._tick(step), SETUP_TICK_MS);
    }

    /**
     * Ask the game to open Alchemy on the step's item and action tab, and open the short window in which the ticks put
     * ∞ and the catalyst right. The one open path: a step's arrival, a Queue it that finds the panel gone or on another
     * item, and the Open Alchemy again button all come through here. Not a queue action: the press of Queue it is
     * still the player's own, once the panel shows the step.
     * @param {Object} step
     * @private
     */
    _openStep(step) {
        step.openedAt = Date.now();
        step.openCalledAt = step.openedAt;
        step.openedAs = step.action;
        step.away = false;
        navigateToAlchemyItem(step.hrid, step.action);
        selectAlchemyTab(step.action, this.timers.scheduleTimeout, () => this.currentStep() === step);
    }

    /** The player's Open Alchemy again (and a Queue it that finds the panel not on the step). */
    reopen() {
        const step = this.currentStep();
        if (!step) return;
        this.message = '';
        this._openStep(step);
        step.problem = this._problem(step, readTransmuteSetup());
        this._render();
    }

    /**
     * Whether the stack is short of one action's bulk, so the game cannot run the action on it at all.
     * @param {Object} step
     * @returns {boolean}
     * @private
     */
    _belowBulk(step) {
        const bulk = Number(dataManager.getItemDetails?.(step.hrid)?.alchemyDetail?.bulkMultiplier) || 1;
        return step.held < bulk;
    }

    /** @private */
    _chooseCatalyst(step) {
        const shown = Number.isFinite(step.perHour) ? { action: step.action, backed: step.backed } : null;
        const ranked = rankAlchemyActions(step.hrid, step.actions || ['transmute'], undefined, shown);
        // No figures at all (prices not loaded): keep the old behavior, Transmute where the item has it
        step.action =
            ranked?.action || (step.actions?.includes('transmute') ? 'transmute' : step.actions?.[0]) || 'transmute';
        step.perHour = ranked?.perHour ?? null;
        step.partial = ranked?.partial ?? false;
        step.bound = ranked?.bound ?? '';
        step.loses = ranked?.loses ?? false;
        step.noneEarns = ranked?.noneEarns ?? false;
        step.backed = ranked?.backed ?? true;
        step.buyersPay = ranked?.buyersPay ?? null;
        let answer = null;
        try {
            answer = computeCatalystAnswer(step.action, { itemHrid: step.hrid, enhancementLevel: 0 });
        } catch (error) {
            console.error('[TransmuteQueueWalk] Catalyst figures failed:', error);
        }
        let choice = chooseCatalyst(answer, ownedCatalystCount);
        // An Iron Cow character cannot buy a catalyst: the best one it holds none of is not advice it can take, so
        // no buy line, no market link and no catalyst in the pre-walk buy list
        if (isIronCowCharacter()) choice = { ...choice, best: null, buyHrid: null };
        step.catalyst = choice;
        step.buyCount = null;
        // The count of the best catalyst the whole stack uses, whether or not any is held: the buy plan subtracts what
        // is in the bag, so holding one copy of 168 needed still leaves 167 to buy
        if (choice.best) {
            const key = answer?.options.find((option) => option.hrid === choice.best)?.key;
            step.buyCount = this._buyCount(step, key);
        }
    }

    /**
     * Choose for a step the walk stands on. A buy walk still going is for the action it was started for, so where that
     * changed it keeps only what the steps left still want.
     * @param {Object} step
     * @private
     */
    _chooseAgain(step) {
        const before = step.action;
        this._chooseCatalyst(step);
        if (!before || step.action === before) return;
        const left = this.steps.filter((other) => other.status === 'pending');
        this._dropBuys(left.map((other) => other.catalyst?.best));
    }

    /**
     * Work the current step's catalyst out again (a catalyst bought, the stack changed, essence and crate prices
     * arrived) and redraw. A changed pick reopens the short window in which the walk puts the slot right, and drops
     * an armed protection confirm, which was for the old setup; an unchanged one leaves both alone. What prices changed
     * never opens Alchemy by itself: the player may be on the market. The step says so, and the next press or the
     * player's return opens it (`_moved`).
     * @param {{byPrice?: boolean, follow?: boolean}} [why] - `byPrice`: a price message. `follow`: the walk was only
     *   waiting for its first figures, so another action is opened at once
     * @private
     */
    _refreshCatalyst({ byPrice = false, follow = false } = {}) {
        const step = this.currentStep();
        if (!step || this.waiting) return;
        const snapshot = () =>
            JSON.stringify([
                step.action,
                step.perHour,
                step.partial,
                step.loses,
                step.noneEarns,
                buyersText(step),
                step.catalyst,
                step.buyCount,
                step.needers,
            ]);
        const before = snapshot();
        const pickBefore = step.catalyst?.pick ?? null;
        const actionBefore = step.action;
        this._chooseAgain(step);
        if (step.action !== actionBefore && this._alreadyQueued(step)) {
            this._dropStep(step, 'already queued');
            return;
        }
        step.needers = this._laterNeeders(step);
        if (snapshot() === before) return;
        const actionChanged = step.action !== actionBefore;
        if ((step.catalyst?.pick ?? null) !== pickBefore || actionChanged) {
            if (follow) step.openedAs = step.action;
            if (follow || (!byPrice && !actionChanged)) step.openedAt = Date.now();
            if (this.armed) {
                this.armed = null;
                this.message = '';
            }
        }
        this._render();
    }

    /**
     * The profit calculator's success chance and bulk count for one action under the live setup, with this catalyst.
     * @param {string} hrid
     * @param {string} action
     * @param {string} key - The calculator's catalyst choice
     * @returns {{successRate: number, bulkMultiplier: number}|null}
     * @private
     */
    _attemptTerms(hrid, action, key, actionContext) {
        if (action === 'transmute') {
            return (
                alchemyProfitCalculator.calculateTransmuteAttemptTerms?.(hrid, {
                    useLiveSetup: true,
                    catalystChoice: key,
                    actionContext,
                }) ?? null
            );
        }
        // Coinify and Decompose: the live-setup figure with this catalyst forced, as the panel's own
        const result =
            action === 'coinify'
                ? alchemyProfitCalculator.calculateCoinifyProfit?.(hrid, 0, true, null, actionContext, key)
                : alchemyProfitCalculator.calculateDecomposeProfit?.(hrid, 0, true, null, actionContext, key);
        return result ? { successRate: result.successRate, bulkMultiplier: result.requirementCosts?.[0]?.count } : null;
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
            const details = dataManager.getItemDetails?.(step.hrid);
            const context = plannedContext();
            const terms = this._attemptTerms(step.hrid, step.action, key, context);
            const bulk = terms?.bulkMultiplier || details?.alchemyDetail?.bulkMultiplier || 1;
            // Only Transmute can hand the item back: Coinify and Decompose consume it for good
            const self =
                step.action === 'transmute'
                    ? (details?.alchemyDetail?.transmuteDropTable || []).find((drop) => drop.itemHrid === step.hrid)
                    : null;
            // A success hands back the mean count times the bulk multiplier, as the profit calculator counts it
            // (alchemy-profit-calculator.js selfReturnCount). Kept local: the shared self-return helper is not on main.
            const selfReturn = self ? (Number(self.dropRate) || 0) * meanCount(self) * bulk : 0;
            // The setup's Conservation, resolved as the profit calculator resolves it for alchemy
            const equipment = context?.equipment ?? dataManager.getEquipment?.();
            const conservation = talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation) || 0;
            return expectedCatalysts({
                // A further round runs on what is expected back, not on what is held when it is queued
                held: step.expected ?? step.held,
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
     * Whether the step's best action changed since Alchemy was opened for it, and the panel does not show it.
     * @param {Object} step
     * @param {Object} setup - From readTransmuteSetup
     * @returns {boolean}
     * @private
     */
    _moved(step, setup) {
        if (!step.openedAs || step.openedAs === step.action) return false;
        return !(setup.panel && setup.itemHrid === step.hrid && setup.tab === step.action);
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
        const moved = this._moved(step, setup);
        if (!moved) {
            step.away = false;
        } else if (!setup.panel) {
            step.away = true;
        } else if (step.away && !this.waiting) {
            // Back on Alchemy, so the action that is best now can be opened
            this.reopen();
            this.timers.scheduleTimeout(() => this._tick(step), SETUP_TICK_MS);
            return;
        }
        const mayAssert = !moved && Date.now() - step.openedAt <= ASSERT_WINDOW_MS && !this.waiting;
        if (mayAssert && !setup.panel && Date.now() - (step.openCalledAt ?? 0) >= REOPEN_EVERY_MS) {
            // The panel has gone (the player left Alchemy for another page): ask the game for it again
            step.openCalledAt = Date.now();
            navigateToAlchemyItem(step.hrid, step.action);
        }
        if (mayAssert && setup.panel) {
            if (setup.itemHrid !== step.hrid) {
                navigateToAlchemyItem(step.hrid, step.action);
            } else if (setup.tab !== null && setup.tab !== step.action) {
                selectAlchemyTab(step.action, this.timers.scheduleTimeout, () => this.currentStep() === step);
            } else if (!setup.infinite) {
                // The catalyst slot is never filled here: only the player's own "Put catalyst in" press does that
                setRepeatInfinite(setup.panel);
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
        if (this._moved(step, setup)) {
            return `${actionLabel(step.action)} is the best action now. Press Queue it to open its tab.`;
        }
        if (!setup.panel) {
            return Date.now() - (step.openedAt ?? 0) > ASSERT_WINDOW_MS ? DID_NOT_OPEN : 'Opening Alchemy…';
        }
        if (setup.itemHrid !== step.hrid) return `The panel does not show ${step.name} yet.`;
        if (setup.tab !== null && setup.tab !== step.action) return `Open the ${actionLabel(step.action)} tab.`;
        if (!setup.infinite) return 'Set Repeat to ∞.';
        const pick = step.catalyst?.pick ?? null;
        if (setup.catalyst === undefined) return 'The catalyst slot cannot be read.';
        if (setup.catalyst !== pick) {
            const slotName = setup.catalyst ? catalystName({ hrid: setup.catalyst }) : 'nothing';
            const holds = `The catalyst slot holds ${slotName}`;
            if (pick) return `${holds}; press Put catalyst in for ${catalystName({ hrid: pick })}.`;
            const unsure = step.catalyst?.noneUnsure;
            if (unsure) return `${holds}. Not taking it out: ${unsure}. Remove it to queue without one, or Skip.`;
            return this._canRemove(step, setup)
                ? `${holds}; press Take catalyst out.`
                : `${holds}; remove it for no catalyst.`;
        }
        return '';
    }

    /**
     * The player's Queue it: one press of the game's Add Queue for the current step. Between steps the same button is
     * Next, which opens the next item and sends nothing.
     * @param {MouseEvent} [event] - The press, to tell a held Enter key from a second press
     * @returns {boolean} Whether a press was sent
     */
    queueIt(event) {
        if (this.active && this.buy) {
            if (this.buy.phase === 'buying') this._leaveBuy();
            else this._pressBuy();
            return false;
        }
        if (this.active && this.pause) {
            if (dataManager.getCurrentCharacterId?.() !== this.characterId) this._end('switched');
            else this._beginStep(this.index + 1);
            return false;
        }
        const step = this.currentStep();
        if (!step) return false;
        if (dataManager.getCurrentCharacterId?.() !== this.characterId) {
            this._end('switched');
            return false;
        }
        // A late answer to an earlier press: the row is already there, so this press must not add a second
        if (this._takeNewRow(dataManager.getCurrentActions?.() || [])) return false;
        // A row appeared that this walk cannot tell from another tab's: nothing more is sent for this step
        if (step.unsure) return this._say(step.unsure);
        if (this.waiting) return false;
        // Before the panel is opened or anything is put in it for an item the tab no longer holds
        if (this._left(step.hrid)) {
            this._skip(step, 'no longer in this tab');
            return false;
        }

        const setup = readTransmuteSetup();
        const otherTab = setup.tab !== null && setup.tab !== step.action;
        if (!setup.panel || setup.itemHrid !== step.hrid || otherTab || this._moved(step, setup)) {
            // Not showing this step (left for another page, or on another item or tab): open it again by the step's own
            // path and let the player press Queue it once it shows
            this.reopen();
            return false;
        }
        // The chosen catalyst is held but not in the slot: this press fills the slot and nothing else
        if (this._needsCatalystFill(step, setup)) {
            this._putCatalyst(step, setup.panel, step.catalyst.pick);
            return false;
        }
        // No catalyst is best and the slot holds one: this press empties the slot and nothing else
        if (this._needsCatalystRemoval(step, setup)) {
            this._takeCatalystOut(step, setup.panel, setup.catalyst);
            return false;
        }
        // The button was drawn for the slot and the slot has since changed: this press must not queue in its place
        if (this.primary !== 'queue') return this._say('The catalyst slot changed — press again.');
        const problem = this._problem(step, setup);
        if (problem) return this._say(problem);
        step.held = heldCounts(step.hrid).plain;
        if (step.held <= 0) {
            this._skip(step, step.extra ? 'none left to queue again' : 'no longer in the inventory');
            return false;
        }
        if (this._belowBulk(step)) {
            this._skip(step, 'fewer copies than one action takes');
            return false;
        }
        const slots = this._slots();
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
        step.needers = this._laterNeeders(step);
        if ((category || step.needers.length) && !this._confirmed(step, category, event)) return false;
        this.armed = null;

        // A row of this action and item that nobody here asked for (another tab, or the player's own hand) is in the
        // queue now: it is not this step's, and a press would add a second one. Count it as existing and say so; the
        // next press goes through.
        const unasked = this._newRows(step, dataManager.getCurrentActions?.() || []);
        if (unasked.length) {
            if (step.asked) {
                // An earlier press of this step was sent and never matched: the row may be its own, so no second press
                step.unsure = UNSURE_TEXT(step);
                return this._say(step.unsure);
            }
            this.queuedBefore = this._alchemyIds();
            return this._say(
                `A ${actionLabel(step.action)} row for ${step.name} was added to the queue since this step opened, ` +
                    'not by this walk. Press Queue it again to add another, or Skip.'
            );
        }
        // What this press asks the game for, so the row that answers it can be told from anyone else's
        step.asked = {
            action: alchemyActionHrid(step.action),
            hrid: step.hrid,
            level: 0,
            catalyst: step.catalyst?.pick ?? null,
            infinite: true,
        };

        this.waiting = true;
        this.message = 'Waiting for the game…';
        this._render();
        // After the player's own click has finished, on the live button as it is then. The press calls the button's
        // React handler directly and dispatches no DOM click, so the action protection's capture-phase guard never
        // sees it: a protected item's confirmation is the walk's own two presses (`_confirmed`), once.
        this.timers.scheduleTimeout(() => {
            if (this.currentStep() !== step || !this.waiting) return;
            if (this._left(step.hrid)) {
                this.waiting = false;
                this._dropStep(step, 'no longer in this tab');
                return;
            }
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
            if (step.unsure) return;
            this.waiting = false;
            this._say("The game didn't queue it — try Queue it again.");
        }, ACCEPT_TIMEOUT_MS);
        return true;
    }

    /**
     * Whether the primary button is "Put catalyst in": the step's chosen catalyst is held, the panel shows the step,
     * and the slot holds something else.
     * @param {Object} step
     * @param {Object} setup - From readTransmuteSetup
     * @returns {boolean}
     * @private
     */
    _needsCatalystFill(step, setup) {
        const pick = step.catalyst?.pick ?? null;
        return Boolean(
            pick &&
            setup.panel &&
            setup.itemHrid === step.hrid &&
            (setup.tab === null || setup.tab === step.action) &&
            setup.catalyst !== undefined &&
            setup.catalyst !== pick
        );
    }

    /**
     * Whether the primary button is "Take catalyst out": no catalyst is the best choice on complete figures, the
     * panel shows the step, the slot holds one, and the slot can be emptied here.
     * @param {Object} step
     * @param {Object} setup - From readTransmuteSetup
     * @returns {boolean}
     * @private
     */
    _needsCatalystRemoval(step, setup) {
        return Boolean(
            step.catalyst &&
            !step.catalyst.pick &&
            !step.catalyst.noneUnsure &&
            setup.panel &&
            setup.itemHrid === step.hrid &&
            (setup.tab === null || setup.tab === step.action) &&
            setup.catalyst &&
            this._canRemove(step, setup)
        );
    }

    /**
     * `canRemoveCatalyst`, asked once for each catalyst seen in a panel's slot: it searches the whole React tree, and
     * the step is read every tick.
     * @param {Object} step
     * @param {Object} setup - From readTransmuteSetup
     * @returns {boolean}
     * @private
     */
    _canRemove(step, setup) {
        const seen = step.removable;
        if (seen?.panel !== setup.panel || seen.hrid !== setup.catalyst) {
            const ok = canRemoveCatalyst(setup.panel);
            step.removable = { panel: setup.panel, hrid: setup.catalyst, ok };
        }
        return step.removable.ok;
    }

    /**
     * The player's "Take catalyst out": empty the game's catalyst slot and wait (bounded) for it to read empty.
     * Presses nothing else. The step's figures are worked out again afterwards, since a change that arrived while
     * waiting was not taken up.
     * @param {Object} step
     * @param {Element} panel
     * @param {string} slotted - The catalyst in the slot
     * @private
     */
    _takeCatalystOut(step, panel, slotted) {
        const name = catalystName({ hrid: slotted });
        if (!removeCatalyst(panel)) {
            this._say(`Could not take ${name} out — remove it yourself.`);
            return;
        }
        this.waiting = true;
        this.message = `Taking ${name} out of the catalyst slot…`;
        this._render();
        const started = Date.now();
        const poll = () => {
            if (this.currentStep() !== step || !this.waiting) return;
            const empty = readTransmuteSetup().catalyst === null;
            if (!empty && Date.now() - started < CATALYST_WAIT_MS) {
                this.timers.scheduleTimeout(poll, CATALYST_POLL_MS);
                return;
            }
            this.waiting = false;
            this._refreshCatalyst();
            if (!empty) this._say(`The catalyst slot did not empty — remove ${name} yourself.`);
            else this._say(`Catalyst out — press ${step.catalyst?.pick ? 'Put catalyst in' : 'Queue it'}`);
        };
        this.timers.scheduleTimeout(poll, CATALYST_POLL_MS);
    }

    /**
     * The player's "Put catalyst in": select the step's catalyst in the game's slot and wait (bounded) for the game
     * to show it. Presses nothing else; the next press of the button is Queue it.
     * @param {Object} step
     * @param {Element} panel
     * @param {string} pick - Catalyst hrid
     * @private
     */
    _putCatalyst(step, panel, pick) {
        const name = catalystName({ hrid: pick });
        if (!selectCatalyst(panel, pick)) {
            this._say(`Could not put ${name} in the catalyst slot — choose it yourself.`);
            return;
        }
        this.waiting = true;
        this.message = `Putting ${name} in the catalyst slot…`;
        this._render();
        const started = Date.now();
        const poll = () => {
            if (this.currentStep() !== step || !this.waiting) return;
            if (readTransmuteSetup().catalyst === pick) {
                this.waiting = false;
                this._say('Catalyst in — press Queue it');
                return;
            }
            if (Date.now() - started >= CATALYST_WAIT_MS) {
                this.waiting = false;
                this._say(`The catalyst slot did not take ${name} — choose it yourself.`);
                return;
            }
            this.timers.scheduleTimeout(poll, CATALYST_POLL_MS);
        };
        this.timers.scheduleTimeout(poll, CATALYST_POLL_MS);
    }

    /**
     * The gate on Queue it for a protected category, a catalyst later steps need, or both: the first press arms and
     * says why, and a press in the confirm window that follows passes. A reason not said yet arms again. Never a skip.
     * @param {Object} step - With `needers` worked out for this press
     * @param {string|null} categoryHrid - The protected category, if the item is in one
     * @param {MouseEvent} [event] - The press, to tell a held Enter key from a second press
     * @returns {boolean} True when this press is the confirming one
     * @private
     */
    _confirmed(step, categoryHrid, event) {
        const reasons = step.needers.map((needer) => `needs:${needer.hrid}`);
        if (categoryHrid) reasons.push(`protected:${categoryHrid}`);
        const armed = this.armed;
        if (armed && armed.hrid === step.hrid && reasons.every((reason) => armed.reasons.has(reason))) {
            return !isHeldKey(armed, event);
        }
        const name =
            categoryHrid &&
            (dataManager.getItemDetails?.(categoryHrid)?.name ||
                String(categoryHrid)
                    .replace('/item_categories/', '')
                    .replace(/_/g, ' ')
                    .replace(/^./, (c) => c.toUpperCase()));
        let why = `Protected category (${name})!`;
        if (step.needers.length) {
            why = categoryHrid
                ? `Protected category (${name}), and this uses up a needed catalyst!`
                : 'This uses up a catalyst a later step needs.';
        }
        const token = { hrid: step.hrid, reasons: new Set(reasons), lastHeldAt: Date.now() };
        this.armed = token;
        this._say(`${why} Press Queue it again to confirm.`);
        this.timers.scheduleTimeout(() => {
            if (this.armed === token) this._disarm('Confirm window passed — press Queue it again');
        }, PROTECT_CONFIRM_MS);
        return false;
    }

    /** @private */
    _disarm(text) {
        this.armed = null;
        this._say(text);
    }

    /** The player's Skip. */
    skip() {
        if (this.active && this.buy) {
            this._leaveBuy();
            return;
        }
        const step = this.currentStep();
        if (!step) return;
        this.declined.add(step.hrid);
        this._skip(step, 'skipped', 'player');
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
    _skip(step, reason, code) {
        step.status = 'skipped';
        this.skipped.push({ hrid: step.hrid, name: stepName(step), reason, code });
        this._requeue(this.index + 1);
        this._beginStep(this.index + 1);
    }

    /**
     * A step finished without the player asking for the next one: leave the alchemy panel alone and wait for Next.
     * After the last step, or with the queue full,
     * there is nothing to wait for.
     * @param {string} text - What happened to the step's item
     * @private
     */
    _pauseAfter(text) {
        this._requeue(this.index + 1);
        const slots = this._slots();
        if (this.index + 1 >= this.steps.length || (slots && slots.free <= 0)) {
            this._beginStep(this.index + 1);
            return;
        }
        this.timers.clearAll();
        this.waiting = false;
        this.armed = null;
        this.message = '';
        this.pause = text;
        // Keep the step's height, so Next sits where Queue it was pressed
        const body = document.querySelector(`#${PANEL_ID} [data-role="body"]`);
        this.pauseHeight = this.collapsed ? 0 : body?.offsetHeight || 0;
        this._render();
    }

    /** The current step's item left the bag, or fell short, by itself. @private */
    _dropStep(step, reason) {
        step.status = 'skipped';
        this.skipped.push({ hrid: step.hrid, name: stepName(step), reason });
        this._pauseAfter(`${stepName(step)}: ${reason}`);
    }

    /**
     * The step's action and item rows in `rows` that were not in the queue when the step opened (or when a stray one
     * was last acknowledged).
     * @param {Object} step
     * @param {Array} rows
     * @returns {Array}
     * @private
     */
    _newRows(step, rows) {
        if (!Array.isArray(rows)) return [];
        const action = alchemyActionHrid(step.action);
        return rows.filter(
            (row) =>
                row?.actionHrid === action &&
                !this.queuedBefore.has(row.id) &&
                parseItemHash(row.primaryItemHash).itemHrid === step.hrid
        );
    }

    /**
     * Take the alchemy row this step's press asked for. Only after a press was sent, and only a row that is the one
     * new row of the step's action and item and matches what the press asked (level, catalyst, ∞). Two new rows, or one
     * that differs, may be another tab's: the step is left open, no further press is sent, and the panel says so.
     * @param {Array} rows
     * @returns {boolean} Whether the row was found (and the step finished)
     * @private
     */
    _takeNewRow(rows) {
        const step = this.currentStep();
        if (!step || !Array.isArray(rows) || !step.asked || step.unsure) return false;
        if (dataManager.getCurrentCharacterId?.() !== this.characterId) return false;
        const found = this._newRows(step, rows);
        if (!found.length) return false;
        const added = found[0];
        const asked = step.asked;
        const level = parseItemHash(added.primaryItemHash).level;
        const catalyst = added.secondaryItemHash ? parseItemHash(added.secondaryItemHash).itemHrid : null;
        const exact = level === asked.level && catalyst === asked.catalyst && !added.hasMaxCount;
        if (found.length > 1 || !exact) {
            this.waiting = false;
            this.timers.clearAll();
            step.unsure = UNSURE_TEXT(step);
            this._say(step.unsure);
            return false;
        }
        step.status = 'queued';
        const note = step.round > 1 ? `, round ${step.round}` : '';
        this.queued.push({ hrid: step.hrid, name: step.name, action: step.action, catalyst, note });
        this._pauseAfter(`Queued ${stepName(step)} (${actionLabel(step.action)})`);
        return true;
    }

    /** @private */
    _onActionsUpdated(data) {
        if (!this.active) return;
        // Rows queued elsewhere change how many steps the queue can still hold
        if (this.buy) this._replanBuy();
        if (this._takeNewRow(data?.endCharacterActions)) return;
        this._recount();
    }

    /** The queue or the bag changed: count the further rounds again, past the step on screen or named. @private */
    _recount() {
        if (!this.active || this.buy) return;
        if (this._requeue(this.index + (this.pause ? 2 : 1))) this._renderAfterPlan();
    }

    /** An item that leaves the bag before it is queued is skipped. @private */
    _onItemsUpdated() {
        if (this.buy) {
            this._replanBuy();
            return;
        }
        this._recount();
        const step = this.currentStep();
        if (!step || this.waiting) return;
        if (heldCounts(step.hrid).plain <= 0) {
            this._dropStep(step, step.extra ? 'none left to queue again' : 'left the inventory');
            return;
        }
        const held = heldCounts(step.hrid).plain;
        if (held !== step.held) {
            step.held = held;
            if (this._belowBulk(step)) {
                this._dropStep(step, 'fewer copies than one action takes');
                return;
            }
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
        this.pause = null;
        this.ending = how;
        const left = this.steps.slice(this.index).filter((step) => step.status === 'pending');
        if (how === 'switched') {
            this.message = 'Character switched — the walk ended.';
        } else if (how === 'full') {
            const { names, rounds } = this._unqueued(left);
            const items = `${names.length} item${names.length === 1 ? '' : 's'}`;
            const head = names.length ? `Queue is full — ${items} not queued: ${names.join(', ')}` : 'Queue is full.';
            this.message = head + this._roundsLine(rounds, 'did not fit');
        } else if (how === 'stopped') {
            const { names, rounds } = this._unqueued(left);
            const tail = names.length ? `; not queued: ${names.join(', ')}` : '.';
            this.message = `Stopped — queued ${this.queued.length}${tail}` + this._roundsLine(rounds, 'left');
        } else {
            this.message = `Done — queued ${this.queued.length}, skipped ${this._skippedLines().length}.`;
        }
        this._render();
    }

    /**
     * What an early end leaves behind: the items with no row in the queue, and the further rounds of items that have
     * one. A first round of an item already in the queue is in neither, as the walk would have skipped it.
     * @private
     */
    _unqueued(left) {
        const actions = new Set(ALCHEMY_ACTION_TYPES.map(alchemyActionHrid));
        // Rows this walk queued count too: one that has since run out was still queued
        const inQueue = new Set(this.queued.map((item) => item.hrid));
        for (const row of dataManager.getCurrentActions?.() || []) {
            if (!actions.has(row?.actionHrid)) continue;
            const { itemHrid, level } = parseItemHash(row.primaryItemHash);
            if (!(level > 0)) inQueue.add(itemHrid);
        }
        const names = new Map();
        const rounds = new Map();
        for (const step of left) {
            if (!inQueue.has(step.hrid)) names.set(step.hrid, step.name);
            else if (step.extra) rounds.set(step.name, (rounds.get(step.name) || 0) + 1);
        }
        return { names: [...names.values()], rounds };
    }

    /** "2 repeat rounds did not fit: A, B ×2" on its own line, or nothing @private */
    _roundsLine(rounds, what) {
        const total = [...rounds.values()].reduce((sum, count) => sum + count, 0);
        if (!total) return '';
        const names = [...rounds].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
        return `\n${total} repeat round${total === 1 ? '' : 's'} ${what}: ${names.join(', ')}`;
    }

    /** The skipped entries that get a line each; the ones not in the inventory fold away instead @private */
    _skippedLines() {
        return this._leftOut().filter((item) => item.code !== 'missing');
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
        if (this.active && this.buy) {
            const total = this.steps.length;
            const buying = this.buy.phase === 'buying';
            line(`Before step 1 of ${total}: buy catalysts for this walk`, 'step');
            for (const item of this.buy.items) {
                const name = catalystName({ hrid: item.hrid });
                const price =
                    item.cost === null ? 'no seller' : `~${formatKMB(item.cost)} coins (${formatKMB(item.ask)} each)`;
                line(`${name} ×${formatWithSeparator(item.count)} — ${price}`, 'buy-item');
            }
            const sum = this.buy.items.reduce((acc, item) => acc + (item.cost || 0), 0);
            // A catalyst with no seller adds nothing, so the total is only what the listed ones cost
            const floor = this.buy.items.some((item) => item.cost === null) ? '≥ ' : '';
            if (sum > 0) line(`Total ${floor}~${formatKMB(sum)} coins`, 'buy-total');
            if (this.buy.leftOut > 0) {
                const steps = this.buy.leftOut === 1 ? '1 step' : `${this.buy.leftOut} steps`;
                const rows = this.buy.free === 1 ? '1 queue row is' : `${this.buy.free} queue rows are`;
                line(
                    `Left out: catalysts for the last ${steps}. Only ${rows} free, so the walk ends before it.`,
                    'buy-left-out',
                    GAME_COLORS.textDim
                );
            }
            line(
                buying
                    ? 'Buying: use the buy walk, then press Continue (the later steps pick the catalysts you hold).'
                    : !this.buy.items.length
                      ? 'Prices moved: no catalyst needs buying now. Press Continue.'
                      : this.buy.changed
                        ? 'Prices moved and changed this list. Check it, then press Buy catalysts.'
                        : 'A row queued without its catalyst never uses one bought later.',
                'status',
                this.buy.changed && !buying ? WARN_COLOR : GAME_COLORS.textDim
            );
        } else if (this.active && this.pause) {
            const next = this.steps[this.index + 1];
            line(
                this.pause,
                'last',
                this.steps[this.index].status === 'queued' ? GAME_COLORS.good : GAME_COLORS.textDim
            );
            line(`Next, step ${this.index + 2} of ${this.steps.length}: ${stepName(next)}`, 'step');
            line(slotsText(this._slots()), 'slots');
            this._leftLine(line);
        } else if (step) {
            const total = this.steps.length;
            const held = step.extra ? '' : ` ×${formatWithSeparator(step.held)}`;
            line(`Step ${this.index + 1} of ${total} · ${stepName(step)}${held}`, 'step');
            if (step.extra) {
                line(`about ${formatWithSeparator(roundAbout(step.expected))} expected back by then`, 'expected');
            }
            const catalyst = (step.catalyst?.label || 'none')
                .replace(/^none/, 'no catalyst')
                .replace(' (no catalyst changes profit)', '');
            line(`${actionLabel(step.action)} · ∞ · ${catalyst}`, 'setup');
            line(slotsText(this._slots()), 'slots');
            this._leftLine(line);
            if (step.movedAfter?.length) {
                const verb = step.movedAfter.length > 1 ? 'need' : 'needs';
                const who = shortList(step.movedAfter);
                line(`Moved after ${who}, which ${verb} this catalyst.`, 'moved', GAME_COLORS.textDim);
            }
            if (step.needers?.length) {
                const who = shortList(step.needers.map((needer) => needer.label));
                const have = `you hold ${formatWithSeparator(step.held)}`;
                line(`Catalyst for ${who}; ${have}, and this step uses them up.`, 'needed', WARN_COLOR);
            }
            if (step.perHour === null && this.order === 'profit') {
                line('No profit figure, so it is listed last', 'unknown', GAME_COLORS.textDim);
            }
            if (step.partial && !step.loses && step.perHour !== null) {
                line(
                    `Profit not fully priced (${step.bound} ${formatKMB(step.perHour)}/hr)`,
                    'partial',
                    GAME_COLORS.textDim
                );
            }
            if (buyersText(step)) {
                const figure = step.perHour === null ? '' : ` (${step.bound}${formatKMB(step.perHour)}/hr)`;
                line(`At the asking price${figure}, ${buyersText(step)}`, 'buyers', GAME_COLORS.textDim).title =
                    BUYERS_TITLE;
            }
            if (step.loses) {
                line(
                    `All alchemy actions lose here (best: ${actionLabel(step.action)} ${formatKMB(step.perHour)}/hr)`,
                    'loses',
                    WARN_COLOR
                );
            }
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
            if (!this.message && step.problem === DID_NOT_OPEN) {
                const again = document.createElement('button');
                again.type = 'button';
                again.textContent = 'Open Alchemy again';
                again.dataset.role = 'reopen';
                styleGameButton(again, 'primary', true);
                fingerSize(again);
                again.addEventListener('click', () => this.reopen());
                lines.push(again);
            }
        } else if (this.message) {
            line(this.message, 'status').style.whiteSpace = 'pre-line';
        }
        if (this.queued.length && !this.active) {
            line(
                `Queued: ${this.queued.map((item) => `${item.name} (${actionLabel(item.action)})${item.note}`).join(', ')}`,
                'queued',
                GAME_COLORS.good
            );
        }
        // Folded: the title line (above) and the one-line summary of the step, or of how the walk ended
        const shown = this.collapsed ? lines.filter((el) => el.dataset.role === 'step') : lines;
        body.replaceChildren(...(this.collapsed && !shown.length ? lines.slice(0, 1) : shown));
        body.style.minHeight = this.active && this.pause && !this.collapsed ? `${this.pauseHeight}px` : '';
        const toggle = panel.querySelector('[data-role="collapse"]');
        if (toggle) {
            toggle.textContent = this.collapsed ? '▸' : '▾';
            toggle.title = this.collapsed ? 'Unfold the panel' : 'Fold the panel to its step line';
        }

        panel.querySelector('[data-role="order-row"]').style.display = this.active && !this.collapsed ? 'flex' : 'none';
        const repeatRow = panel.querySelector('[data-role="repeat-row"]');
        repeatRow.style.display = this.active && !this.collapsed ? 'flex' : 'none';
        const repeatTick = repeatRow.querySelector('input');
        repeatTick.checked = this.repeat;
        repeatTick.disabled = this.buy?.phase === 'buying';
        const orderSelect = panel.querySelector('[data-role="order"]');
        // Written only when it differs, so a redraw leaves an open list alone
        this._syncGivenOption(orderSelect);
        if (orderSelect.value !== this.order) orderSelect.value = this.order;
        // The buy walk is filling forms: a reorder here could leave the buy step and open Alchemy under it
        orderSelect.disabled = this.buy?.phase === 'buying';

        const buttons = panel.querySelector('[data-role="buttons"]');
        // Folded, only Stop stays: a Queue it without the status line above it would be a blind press, and a
        // folded walk must still be stoppable without unfolding it first
        buttons.style.display = 'flex';
        const queueButton = buttons.querySelector('[data-role="queue"]');
        const skipButton = buttons.querySelector('[data-role="skip"]');
        const buyStep = this.active && this.buy;
        const paused = this.active && Boolean(this.pause);
        queueButton.hidden = !step && !buyStep && !paused;
        queueButton.disabled = (!step && !buyStep && !paused) || this.waiting;
        skipButton.hidden = (!step && !buyStep) || (buyStep && this.buy.phase === 'buying');
        const setup = step ? readTransmuteSetup() : null;
        const fill = Boolean(step) && this._needsCatalystFill(step, setup);
        const take = Boolean(step) && !fill && this._needsCatalystRemoval(step, setup);
        this.primary = take ? 'take' : fill ? 'put' : 'queue';
        queueButton.textContent = buyStep
            ? this.buy.phase === 'buying' || !this.buy.items.length
                ? 'Continue'
                : 'Buy'
            : paused
              ? 'Next'
              : fill
                ? 'Put catalyst in'
                : take
                  ? 'Take catalyst out'
                  : 'Queue it';
        // When every action loses, or none earns what anybody would pay, Skip is the highlighted choice and Queue it
        // the quiet one
        const lose = Boolean(step?.loses || step?.noneEarns);
        if (queueButton.dataset.variant !== (lose ? 'quiet' : 'primary')) {
            restyle(queueButton, lose ? 'quiet' : 'primary');
            restyle(skipButton, lose ? 'primary' : 'quiet');
        }
        buttons.querySelector('[data-role="stop"]').textContent = this.active ? 'Stop' : 'Close';
        for (const button of buttons.querySelectorAll('button')) {
            if (this.collapsed && button.dataset.role !== 'stop') button.hidden = true;
        }
        this._renderSkipped(panel);
    }

    /** @private */
    _leftLine(line) {
        if (this.leftAfter === null) return;
        const count = formatWithSeparator(roundAbout(this.leftAfter));
        const after = this.queueShort ? 'After the last step that fits' : 'After the last step';
        line(`${after}: about ${count} marked left`, 'left', GAME_COLORS.textDim);
    }

    /**
     * What the walk left out, under the buttons so that nothing here moves them: a line each, then the items not in
     * the inventory folded into one. The fold button is built once, so a redraw keeps the keyboard focus on it.
     * @param {HTMLElement} panel
     * @private
     */
    _renderSkipped(panel) {
        const footer = panel.querySelector('[data-role="footer"]');
        const list = this.collapsed ? [] : this._leftOut();
        const missing = list.filter((item) => item.code === 'missing');
        // Marked items with none held that are expected back, the most first
        const back = this.collapsed ? [] : [...this.comingBack].sort((a, b) => b[1] - a[1]);
        const elsewhere = this.collapsed ? [] : this.elsewhere;
        const shows = list.length || back.length || elsewhere.length;
        footer.style.display = shows ? 'block' : 'none';
        const coming = footer.querySelector('[data-role="coming-back"]');
        coming.hidden = !back.length;
        const shown = back.slice(0, COMING_NAMES).map(([hrid]) => this.marked.find((item) => item.hrid === hrid).name);
        const more = back.length > COMING_NAMES ? ` +${back.length - COMING_NAMES} more` : '';
        coming.textContent = back.length
            ? `Should come back, but you have none to queue: ${shown.join(', ')}${more}`
            : '';
        footer.querySelector('[data-role="skipped-lines"]').replaceChildren(
            ...(this.collapsed ? [] : this._skippedLines()).map((item) => {
                const el = document.createElement('div');
                el.dataset.role = 'skipped';
                const why = item.code === 'player' ? '' : `: ${item.reason}`;
                el.textContent = `Skipped ${item.name}${why}`;
                el.style.color = GAME_COLORS.textDim;
                return el;
            })
        );
        const fold = footer.querySelector('[data-role="missing-toggle"]');
        const names = footer.querySelector('[data-role="missing-names"]');
        const folded = missing.length + elsewhere.length;
        const open = this.missingOpen && folded > 0;
        const items = missing.length === 1 ? '1 marked item' : `${missing.length} marked items`;
        const nameOf = ({ hrid, name }) => {
            const count = this.comingBack.get(hrid);
            return count ? `${name} (about ${formatWithSeparator(roundAbout(count))} back)` : name;
        };
        const away = `${elsewhere.length} in another tab`;
        const summary = !missing.length
            ? `${elsewhere.length} item${elsewhere.length === 1 ? '' : 's'} shown in another tab`
            : `${items} not in your inventory${elsewhere.length ? `, ${away}` : ''}`;
        fold.hidden = !folded;
        fold.textContent = folded ? `${open ? '▾' : '▸'} ${summary}` : '';
        fold.setAttribute('aria-expanded', String(open));
        names.hidden = !open;
        const expected = (item) => this.comingBack.get(item.hrid) || 0;
        const missingNames = [...missing]
            .sort((a, b) => expected(b) - expected(a))
            .map(nameOf)
            .join(', ');
        const lines = [missingNames, ...elsewhere.map((item) => `${item.name}: shown in ${item.tabName}`)];
        names.style.whiteSpace = 'pre-line';
        names.textContent = open ? lines.filter(Boolean).join('\n') : '';
        if (!shows) return;
        // A long list scrolls in the room left under the buttons instead of running off the screen
        const room = (window.innerHeight || 0) - footer.getBoundingClientRect().top - 16;
        footer.style.maxHeight = `${Math.max(64, Math.round(room))}px`;
    }

    /** The given order is a choice only in a walk that was started with one. @private */
    _syncGivenOption(select) {
        const [value, label] = GIVEN_OPTION;
        const held = select.querySelector(`option[value="${value}"]`);
        if (!this.hasGivenOrder) held?.remove();
        else if (!held) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            select.appendChild(option);
        }
    }

    /** @private */
    _ensurePanel() {
        let panel = document.getElementById(PANEL_ID);
        if (panel) return panel;
        panel = document.createElement('div');
        panel.id = PANEL_ID;
        Object.assign(panel.style, {
            position: 'fixed',
            // In the floating-panel band: without a z-index the game's own text draws over the panel
            zIndex: String(config.Z_FLOATING_PANEL),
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
        title.textContent = `Queue alchemy${this.tabName ? ` — ${this.tabName}` : ''}`;
        handle.appendChild(title);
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
        handle.appendChild(toggle);
        panel.appendChild(handle);
        // Built once, outside the redrawn body, so a redraw never closes an open list
        const orderRow = document.createElement('label');
        orderRow.dataset.role = 'order-row';
        Object.assign(orderRow.style, { display: 'flex', alignItems: 'center', gap: '6px' });
        orderRow.append('Order');
        const orderSelect = document.createElement('select');
        orderSelect.dataset.role = 'order';
        Object.assign(orderSelect.style, {
            font: 'inherit',
            color: GAME_COLORS.text,
            background: GAME_FRAME.background,
            border: GAME_FRAME.border,
            borderRadius: '4px',
            minWidth: '0',
        });
        if (hasCoarsePointer()) orderSelect.style.minHeight = '32px';
        for (const [value, label] of ORDER_OPTIONS) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            orderSelect.appendChild(option);
        }
        orderSelect.addEventListener('change', () => this._applyOrder(orderSelect.value));
        orderRow.appendChild(orderSelect);
        panel.appendChild(orderRow);
        const repeatRow = document.createElement('label');
        repeatRow.dataset.role = 'repeat-row';
        Object.assign(repeatRow.style, { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' });
        if (hasCoarsePointer()) repeatRow.style.minHeight = '32px';
        const repeatTick = document.createElement('input');
        repeatTick.type = 'checkbox';
        repeatTick.dataset.role = 'repeat';
        repeatTick.addEventListener('change', () => this._setRepeat(repeatTick.checked));
        repeatRow.append(repeatTick, 'Queue again what comes back');
        panel.appendChild(repeatRow);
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
            button.dataset.variant = variant;
            styleGameButton(button, variant, true);
            fingerSize(button);
            // Queue it sends a game action: a held Enter must not queue the next step
            if (role === 'queue') blockHeldKey(button);
            button.addEventListener('click', onClick);
            buttons.appendChild(button);
        };
        add('Queue it', 'queue', 'primary', (event) => this.queueIt(event));
        add('Skip', 'skip', 'quiet', () => this.skip());
        add('Stop', 'stop', 'quiet', () => this.stop());
        panel.appendChild(buttons);
        panel.appendChild(this._buildSkippedFooter());
        markToolashaSurface(panel, 'panel');
        document.body.appendChild(panel);
        // Centered under the header at first; left/top in pixels so a drag moves it from where it is drawn
        const width = panel.getBoundingClientRect().width || 0;
        panel.style.left = `${Math.max(8, Math.round(((window.innerWidth || 0) - width) / 2))}px`;
        registerFloatingPanel(panel);
        // Where the player left it last time wins over the centered start; a drag is saved so the next walk opens there
        restoreGeometry(panel, GEOMETRY_KEY, { width: 200, height: 80 }).catch((error) =>
            console.error('[TransmuteQueueWalk] Restoring the panel position failed:', error)
        );
        // Left folded last time: fold again once storage answers (an unfold or fold meanwhile is newer and wins)
        const foldedBefore = this.collapsed;
        wasCollapsed(GEOMETRY_KEY).then((saved) => {
            if (this.collapsed !== foldedBefore || !panel.isConnected || saved === this.collapsed) return;
            this.collapsed = saved;
            this._render();
        });
        const detach = makeDraggable(panel, handle, (position) => {
            saveGeometry(GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
            // The room under the buttons is another one now
            this._renderSkipped(panel);
        });
        this.panelCleanup = () => {
            detach?.();
            unregisterFloatingPanel(panel);
        };
        return panel;
    }

    /** @private */
    _buildSkippedFooter() {
        const footer = document.createElement('div');
        footer.dataset.role = 'footer';
        Object.assign(footer.style, { display: 'none', overflowY: 'auto' });
        const lines = document.createElement('div');
        lines.dataset.role = 'skipped-lines';
        const coming = document.createElement('div');
        coming.dataset.role = 'coming-back';
        // Wraps at the panel's width without widening it, as the names below
        Object.assign(coming.style, { width: '0', minWidth: '100%' });
        const fold = document.createElement('button');
        fold.type = 'button';
        fold.dataset.role = 'missing-toggle';
        styleGameButton(fold, 'quiet', true);
        if (hasCoarsePointer()) fold.style.minHeight = '32px';
        fold.addEventListener('click', () => {
            this.missingOpen = !this.missingOpen;
            this._render();
        });
        const names = document.createElement('div');
        names.dataset.role = 'missing-names';
        // Takes the panel's width without adding to it: a wider panel could unwrap lines above and move the buttons
        Object.assign(names.style, { width: '0', minWidth: '100%', marginTop: '4px', color: GAME_COLORS.textDim });
        footer.append(coming, lines, fold, names);
        return footer;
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
