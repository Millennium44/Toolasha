/**
 * Guided crafting walk.
 *
 * The crafting plan already says what to make and in what order; what it cannot
 * do from a list is put you in front of each step. This walks the plan: it opens
 * the game on one step's action, types that step's count into the game's own
 * count box, and then stops. Adapted from MWITools semiAutoTrain,
 * CC-BY-NC-SA-4.0, see third-party/mwitools/.
 *
 * **One user click is one game action, always.** The walk never presses a game
 * button. It navigates and it pre-fills; the press that queues the action is
 * always the player's, on the game's own control, and the walk only advances
 * once the server has answered that press with an `actions_updated` naming the
 * action the step asked for. Nothing is chained, nothing fires on a timer.
 *
 * A step the plan says to buy rather than craft opens the marketplace on that
 * item instead, and waits for the item to actually arrive in the inventory
 * before moving on — the purchase, like the queue press, is the player's.
 *
 * A step may also name an item that has to be *selected* before its count means
 * anything — an alchemy action is one action for every item in the game, and the
 * item is chosen in a slot the game gives no handler for. Such a step navigates
 * to the action and then waits, without pre-filling, until the panel itself says
 * the named item is in the slot: a count typed against the wrong item is a count
 * the player did not ask for, and the press that follows it is theirs.
 *
 * The arrows on the bar go back and forward between the steps. A step shown again is opened as it was the first
 * time, except one that is already queued, which types no count. A row that arrives is credited to its own step,
 * shown or not, and the walk ends only when no step is left open.
 *
 * The walk lives in memory only: a reload ends it, a character switch ends it,
 * and Stop ends it. Nothing about it is written anywhere.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { getInventoryCount } from '../../utils/house-cost-calculator.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { navigateToAction, navigateToAlchemyItem } from '../../utils/item-navigation.js';
import { selectAlchemyTab } from '../../utils/alchemy-navigation.js';
import { readAlchemyTabType } from '../alchemy/alchemy-tabs.js';
import { hasCoarsePointer, isMobileMode } from '../../utils/mobile.js';
import { makeDraggable } from '../../utils/floating-panel.js';
import { clampPanelToViewport, clearPosition, restoreGeometry, saveGeometry } from '../../utils/panel-geometry.js';
import { PANEL_Z_CAP, registerFloatingPanel, unregisterFloatingPanel } from '../../utils/panel-z-index.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { leafSource } from './leaf-source.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { findActionInput, resolveDetailPanel } from '../../utils/action-panel-helper.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { GAME } from '../../utils/selectors.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { openLootWalk, transmuteQueueWalk } from '../../utils/bundle-bridge.js';
import { normalizePlannedSurplus } from './crafting-plan-surplus.js';
import { keepWindowClear } from './walk-window-clearance.js';

const STRIP_ID = 'mwi-crafting-walk-strip';
/** Over the floating panels, under the confirmations that are appended later at this height or above it */
const STRIP_Z = PANEL_Z_CAP + 1;

/** Where the bar's position is remembered (the shared panel-geometry record, as for every movable panel) */
const STRIP_GEOMETRY_KEY = 'craftingWalkStrip';
/** The smallest the bar may be pushed to by the clamp */
const STRIP_MIN = { width: 120, height: 24 };
const CURRENT_CLASS = 'mwi-crafting-walk-current';

/** Attribute the plan display tags its rows with, so a step can point at its own row */
export const WALK_KEY_ATTRIBUTE = 'data-mwi-walk-key';

/** How long to leave the game to draw the action panel before looking for its count box */
const NAV_SETTLE_MS = 100;
/** How many of those waits to spend before giving up on pre-filling a step */
const NAV_RETRY_LIMIT = 15;

/**
 * How often to look again for a step whose item the player still has to select.
 *
 * Slower than {@link NAV_SETTLE_MS} and not spent against the navigation
 * retries, because this is not waiting on the game to draw — it is waiting on a
 * person to put an item in a slot. The idle timeout below is what ends it.
 */
const ITEM_WAIT_POLL_MS = 500;

/**
 * How the alchemy item is held in the slot. The game's item-menu handler sets its override for one tick only, and
 * the game re-picks the slot itself when a row starts running or the tab changes, so the slot is read back and the
 * handler re-asserted a bounded number of times rather than trusted once.
 */
const ALCHEMY_SETTLE_MS = 600;
const ALCHEMY_RETRY_MS = 700;
const ALCHEMY_WATCH_MS = 1000;
/** Re-assertions in a row before the walk leaves the choice to the player, and in total for one step */
const ALCHEMY_ATTEMPTS_PER_RUN = 6;
const ALCHEMY_ATTEMPTS_TOTAL = 30;
/** Writes to one count box before the walk stops fighting a box that will not keep the figure */
const COUNT_WRITES_PER_BOX = 5;
/**
 * How long after a step starts (or after its item arrives in the bag) the walk may navigate or click a tab to put the
 * item right. After that the player is in charge of the panel: a mismatch is reported, never undone.
 */
const ALCHEMY_ASSERT_WINDOW_MS = 10_000;

/**
 * How long a step may sit untouched before the walk ends itself.
 *
 * The walk waits on a press, not on a craft: the press that queues an hour of
 * cheesesmithing arrives in seconds. A step still waiting a quarter of an hour
 * later is a player who walked away, and a walk that outlives their attention
 * is a strip on screen pointing at a plan they have stopped following.
 */
const IDLE_TIMEOUT_MS = 15 * 60_000;

/**
 * The one step a plan node contributes, or null when it contributes none.
 *
 * The rejections are the plan's, not the walk's: coins are not bought on the
 * marketplace, a leg the plan sized at nothing is nothing to do, and a craft leg
 * with no action behind it cannot be opened. Exported because anything that
 * reasons about the same steps — the merge across several plans above all — must
 * agree with the walk about which nodes are steps and what each one is called,
 * and a second copy of this predicate is a second answer waiting to diverge.
 *
 * @param {Object} node - A `CraftingPlanNode`
 * @returns {{key: string, kind: 'craft'|'buy', itemHrid: string, itemName: string,
 *   actionHrid: string|null, count: number, actions: number, outputCount: number}|null} The step, or null
 */
export function walkStepFor(node) {
    if (!node) return null;
    if (node.itemHrid === '/items/coin') return null;
    const count = Math.ceil(node.stepCount ?? node.quantity);
    if (!(count > 0)) return null;
    const isCraft = node.strategy === 'craft';
    if (isCraft && !node.actionHrid) return null;
    if (isCraft && !(node.actionsNeeded > 0)) return null;

    return {
        // The item this craft upgrades: the game drops a press for it unless it is in the bag
        upgradeItemHrid: isCraft
            ? dataManager.getInitClientData?.()?.actionDetailMap?.[node.actionHrid]?.upgradeItemHrid || null
            : null,
        key: isCraft ? `craft:${node.actionHrid}` : `buy:${node.itemHrid}`,
        kind: isCraft ? 'craft' : 'buy',
        itemHrid: node.itemHrid,
        itemName: node.itemName,
        actionHrid: isCraft ? node.actionHrid : null,
        count,
        actions: isCraft ? node.actionsNeeded || 0 : 0,
        outputCount: isCraft ? node.outputCount || 1 : 1,
    };
}

/**
 * Every action some plans craft with, for the claim made on their behalf: the panel of any of them is a step of
 * the same job.
 * @param {Array<Object>} plans - Root plan nodes
 * @returns {Array<string>} Action hrids, each once
 */
export function planCraftActions(plans) {
    const actions = new Set();
    (function collect(nodes) {
        for (const node of nodes || []) {
            if (node?.strategy === 'craft' && node.actionHrid) actions.add(node.actionHrid);
            collect(node?.children);
        }
    })(plans);
    return [...actions];
}

/**
 * Flatten a computed plan into the steps a walk performs, leaves first.
 *
 * Nodes are collected in post-order and repeated action rows are merged. A
 * stable dependency ordering then accounts for material and planned-surplus
 * prerequisites found on later occurrences of a merged action.
 *
 * Coins are not a step (they are not bought on the marketplace), and neither is
 * a leg the plan sized at nothing.
 *
 * @param {Object} plan - Root `CraftingPlanNode` from `computeBestCraftingPlan`
 * @param {Object} [options]
 * @param {boolean} [options.surplusNormalized=false] - Whether planned output has already been reconciled
 * @param {Array<Object>} [options.inventory] - Effective unenhanced bag inventory available to the walk
 * @returns {Array<{key: string, kind: 'craft'|'buy', itemHrid: string, itemName: string,
 *   actionHrid: string|null, count: number, actions: number, outputCount: number}>} Steps in dependency order
 */
export function buildWalkSteps(plan, { surplusNormalized = false, inventory = [] } = {}) {
    const steps = [];
    const byKey = new Map();
    const executionPlan = surplusNormalized ? plan : normalizePlannedSurplus(plan, { inventory });
    const craftDemandByKey = new Map();

    (function collectCraftDemand(node) {
        if (!node) return;
        if (node.strategy === 'craft' && node.actionHrid) {
            const count = Math.ceil(node.stepCount ?? node.quantity);
            if (count > 0) {
                const key = `craft:${node.actionHrid}`;
                craftDemandByKey.set(key, (craftDemandByKey.get(key) || 0) + count);
            }
        }
        for (const child of node.children || []) collectCraftDemand(child);
    })(executionPlan);

    const emit = (node) => {
        const step = walkStepFor(node);
        if (!step) return;

        const existing = byKey.get(step.key);
        if (existing) {
            existing.count += step.count;
            // Each node was normalized in traversal order, so its action count
            // already reflects surplus consumed by prior branches.
            existing.actions += step.actions;
            return;
        }

        byKey.set(step.key, step);
        steps.push(step);
    };

    (function walk(node) {
        if (!node) return;
        for (const child of node.children || []) walk(child);
        emit(node);
    })(executionPlan);

    const walkIndex = new Map(steps.map((step, index) => [step.key, index]));
    const before = new Map(steps.map((step) => [step.key, new Set()]));
    const after = new Map(steps.map((step) => [step.key, new Set()]));
    const addDependency = (producer, consumer) => {
        if (!producer || !consumer || producer === consumer || !before.has(producer) || !before.has(consumer)) return;
        before.get(consumer).add(producer);
        after.get(producer).add(consumer);
    };

    (function collectDependencies(node, consumerKey) {
        if (!node) return;
        const key = walkStepFor(node)?.key || null;
        for (const dependency of node.plannedDependencies || []) addDependency(dependency, consumerKey);
        for (const child of node.children || []) collectDependencies(child, key || consumerKey);
        addDependency(key, consumerKey);
    })(executionPlan, null);

    const remainingBefore = new Map([...before].map(([key, dependencies]) => [key, dependencies.size]));
    const ready = [...before.keys()].filter((key) => remainingBefore.get(key) === 0);
    const ordered = [];
    while (ready.length > 0) {
        ready.sort((left, right) => walkIndex.get(left) - walkIndex.get(right));
        const key = ready.shift();
        ordered.push(byKey.get(key));
        for (const consumer of after.get(key)) {
            const remaining = remainingBefore.get(consumer) - 1;
            remainingBefore.set(consumer, remaining);
            if (remaining === 0) ready.push(consumer);
        }
    }

    // Surplus reconciliation can reduce a later repeated node to zero actions.
    // Its demand still belongs in the step label, even though its actions have
    // already been covered by an earlier craft (or by owned inventory).
    const orderedSteps = ordered.length === steps.length ? ordered : steps;
    for (const step of orderedSteps) {
        if (step.kind === 'craft') step.count = craftDemandByKey.get(step.key) || step.count;
    }

    return orderedSteps;
}

/**
 * The item an action panel currently has selected, for the actions that are
 * chosen by item rather than being an action apiece.
 *
 * Read off the requirement row's sprite, which is the only place the game states
 * it — there is no handler and no field to ask.
 *
 * @param {HTMLElement} panel - An action detail panel
 * @returns {string|null} Item hrid, or null when nothing is selected
 */
function selectedItemHrid(panel) {
    // A crafting recipe (or an enhancing one) can need the very item an alchemy step waits for: its requirement
    // row is not the alchemy slot
    const use = [
        ...panel.querySelectorAll(
            '[class*="SkillActionDetail_itemRequirements"] [class*="Item_itemContainer"] svg use'
        ),
    ].find((node) => !node.closest(`${GAME.SKILL_ACTION_DETAIL_REGULAR}, ${GAME.ENHANCING_COMPONENT}`));
    // Many item icons carry only the namespaced attribute
    const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
    const id = href.split('#')[1];
    return id ? `/items/${id}` : null;
}

/**
 * Put the bar where it was left, once storage answers. A storage failure leaves it at its default.
 * @param {HTMLElement} strip - The bar
 * @returns {Promise<void>}
 */
async function restoreStripPosition(strip) {
    try {
        await restoreGeometry(strip, STRIP_GEOMETRY_KEY, STRIP_MIN);
    } catch (error) {
        console.error('[CraftingPlanWalk] Restoring the bar position failed:', error);
    }
}

/**
 * Remember where the bar was dropped.
 * @param {{left: number, top: number}} position - Pixels
 * @returns {Promise<void>}
 */
async function saveStripPosition(position) {
    try {
        await saveGeometry(STRIP_GEOMETRY_KEY, position);
    } catch (error) {
        console.error('[CraftingPlanWalk] Saving the bar position failed:', error);
    }
}

/**
 * Forget the bar's saved position, so it opens at its default again.
 * @returns {Promise<void>}
 */
async function forgetStripPosition() {
    try {
        await clearPosition(STRIP_GEOMETRY_KEY);
    } catch (error) {
        console.error('[CraftingPlanWalk] Forgetting the bar position failed:', error);
    }
}

/**
 * The enhancement levels of an item's copies in the bag (worn copies are not in it), lowest first.
 * @param {string} itemHrid
 * @returns {number[]}
 */
function bagLevels(itemHrid) {
    return (dataManager.getInventory?.() || [])
        .filter(
            (item) =>
                item.itemHrid === itemHrid && item.itemLocationHrid === '/item_locations/inventory' && item.count > 0
        )
        .map((item) => item.enhancementLevel || 0)
        .sort((a, b) => a - b);
}

/**
 * Whether a craft step can be opened. One copy of the upgrade item is enough to queue it (the rest arrive from the
 * row ahead of it). The game picks a +0 copy by itself even when none is held, so while the queue will make one, a
 * held +N copy does not count.
 * @param {Object} step
 * @returns {boolean} True too for a step with nothing to upgrade
 */
function upgradeHeld(step) {
    if (step.kind !== 'craft' || !step.upgradeItemHrid || !(step.actions > 0)) return true;
    const levels = bagLevels(step.upgradeItemHrid);
    return levels.length > 0 && (levels[0] === 0 || !queueWillMake(step.upgradeItemHrid));
}

/** The name of a step's upgrade item */
function upgradeName(step) {
    return dataManager.getItemDetails?.(step.upgradeItemHrid)?.name || step.upgradeItemHrid.split('/').pop();
}

/**
 * What a step opened with only an enhanced copy held asks of the player; '' once a plain copy is there.
 * @param {Object} step
 * @returns {string}
 */
function pickLine(step) {
    if (!step.needsPick || step.done) return '';
    const [level] = bagLevels(step.upgradeItemHrid);
    return level > 0 ? `Pick your +${level} ${upgradeName(step)} in the game, it is not picked by itself. ` : '';
}

/**
 * Whether a queued row will make an item: nothing behind a row with no count is ever reached.
 * @param {string} itemHrid
 * @returns {boolean}
 */
function queueWillMake(itemHrid) {
    const actions = dataManager.getInitClientData?.()?.actionDetailMap;
    const rows = [...(dataManager.getCurrentActions?.() || [])].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    for (const row of rows) {
        if (actions?.[row.actionHrid]?.outputItems?.some((output) => output.itemHrid === itemHrid)) return true;
        if (!row.hasMaxCount) return false;
    }
    return false;
}

/**
 * The line of a craft step that started without its upgrade item: waiting, missing, or ready to open.
 * @param {Object} step
 * @returns {string}
 */
function waitingLine(step) {
    const name = upgradeName(step);
    if (upgradeHeld(step)) return `1 ${name} is ready`;
    return queueWillMake(step.upgradeItemHrid)
        ? `Waiting for 1 ${name}, still being made`
        : `Missing 1 ${name}: nothing queued will make it. Skip to go on`;
}

/**
 * How many actions of a gathering spot give a count of an item, by its drop table (no bonuses, so never short).
 * @returns {number} 0 when the table says nothing
 */
function gatherActions(actionHrid, itemHrid, count) {
    const drops = dataManager.getInitClientData?.()?.actionDetailMap?.[actionHrid]?.dropTable || [];
    const perAction = drops
        .filter((drop) => drop.itemHrid === itemHrid)
        .reduce((sum, drop) => sum + (drop.dropRate * (drop.minCount + drop.maxCount)) / 2, 0);
    return perAction > 0 ? Math.ceil(count / perAction) : 0;
}

/**
 * A gather queued with no count runs forever, and everything queued after it waits.
 * @param {Object} step
 * @returns {string}
 */
function endlessGatherNote(step) {
    if (!step.sourceActionHrid || step.done) return '';
    const endless = (dataManager.getCurrentActions?.() || []).some(
        (row) => row.actionHrid === step.sourceActionHrid && !row.hasMaxCount
    );
    return endless ? ' ⚠ Queued with no count: set a count, or what follows waits behind it' : '';
}

/**
 * The number on a step's line. A craft making one item an action shows what the count box gets, which held stock
 * can put below the plan's demand.
 */
function shownCount(step) {
    return step.kind === 'craft' && step.outputCount === 1 && step.actions > 0 ? step.actions : step.count;
}

/** What a queued step says when the row the server kept holds more than was typed; '' otherwise */
function queuedMore(step) {
    if (!step.done || step.kind !== 'craft' || !(step.queuedCount > step.actions && step.actions > 0)) return '';
    const count = formatWithSeparator(step.queuedCount);
    const verb = step.shortName ? `${step.shortName} ` : '';
    const perAction = step.perCraft ?? step.outputCount ?? 1;
    return perAction > 1 ? `${verb}${step.itemName}, count ${count}` : `${verb}${count} × ${step.itemName}`;
}

/** Still to be queued or skipped */
const isOpen = (step) => !step.done && !step.skipped && !step.passed;

/** What a walk leaves on its steps; a walk of the same objects starts without any of it */
const WALK_FLAGS = [
    'lead',
    'done',
    'skipped',
    'passed',
    'visited',
    'unopenable',
    'gatherQueued',
    'alreadyQueued',
    'nothingNow',
    'nothingLine',
    'unseenWarn',
];

/** Human wording for one step, e.g. `craft 40 Rough Leather`. */
function stepLabel(step) {
    const verb = step.kind === 'craft' ? 'craft' : step.getVerb?.toLowerCase() || 'buy';
    const from = step.getVerb && step.where ? ` (${step.where})` : '';
    const wording = `${verb} ${formatWithSeparator(shownCount(step))} ${step.itemName}${from}`;
    // A caller's own label may say "buy": a step with a source is worded from the source
    const base = step.getVerb ? wording : step.label || wording;
    const warn = step.warn ? ` ⚠ ${step.warn}` : '';
    // A step that has been queued has nothing left to press: it says so, and keeps any warning in view
    if (step.done) return `${step.kind === 'craft' ? 'Queued' : 'Done'} ✓ ${queuedMore(step) || base}${warn}`;
    if (step.nothingNow) {
        if (step.nothingLine) return `${step.nothingLine}${warn}`;
        return `${step.gather ? 'gather' : verb} ${step.itemName}: nothing more of it can be queued now${warn}`;
    }
    if (step.alreadyQueued) return `${base}, already queued${warn}`;
    // The count box, said truthfully for the steps that type one: "filled" only when the box was read back showing it
    const countNote =
        step.verifyCount && step.actions > 0
            ? step.countFilled
                ? ` — count ${formatWithSeparator(step.actions)} filled`
                : step.playerEdited
                  ? ` — count box left as you set it (the plan asks for ${formatWithSeparator(step.actions)})`
                  : ` — type ${formatWithSeparator(step.actions)} in the count box`
            : '';
    if (!step.alchemyType) return `${base}${countNote}${warn}`;
    // Said plainly, because the script never presses a game button: the player's press queues the row.
    // "In the slot" only when the slot was read showing the item.
    let pressNote;
    if (step.itemSelected) {
        pressNote = `${step.itemName} is in the slot; the Start press is yours`;
    } else if (step.itemAbsent) {
        pressNote =
            `${step.itemName} is not in your bag yet, so the game cannot offer it. It is chosen for you as soon as ` +
            'it arrives; Skip to leave this for later';
    } else {
        pressNote = `choose ${step.itemName} in the slot, then press Start`;
    }
    const slot = step.slotNote ? ` (${step.slotNote})` : '';
    return `${base}${countNote} — ${pressNote}${slot}${warn}`;
}

/** The starter name Crafting Plan's own surfaces (the plan's Walk button, the task board's walk) use */
export const CRAFTING_PLAN_STARTER = 'crafting-plan';

class CraftingPlanWalk {
    constructor() {
        this.isInitialized = false;
        /** Who started the running walk (see {@link CraftingPlanWalk#start}), null when none */
        this.starter = null;
        /** Crafting Plan was turned off while another surface's walk was running; finish the teardown when it ends */
        this._disablePending = false;
        this.unregisterHandlers = [];
        this.timerRegistry = createTimerRegistry();
        /** @type {Array<Object>} */
        this.steps = [];
        this.index = 0;
        /** The farthest step shown so far: every step up to it has been visited */
        this.reached = 0;
        /** Ids of the gathering rows already taken as a material step's */
        this.claimedRows = new Set();
        this.active = false;
        /** What the inventory must reach before a buy step is satisfied */
        this.buyTarget = 0;
        /**
         * Action ids already queued for the current step's action when the step
         * began. `endCharacterActions` carries existing actions alongside new
         * ones, so a step whose action the player had queued already — or is
         * performing right now — would otherwise advance on the next queue
         * event of any kind, with nothing pressed.
         * @type {Set<*>}
         */
        this.queuedBefore = new Set();
        /** The step whose count box is being filled or watched */
        this._fillStep = null;
        /** Why the walk ended, shown in the strip until it is dismissed */
        this.message = '';
        /** @type {((step: Object) => void)|null} The seam hook itself */
        this._stepHook = null;
        /**
         * Whether {@link _stepHook} was installed for the walk that is about to
         * start, rather than left behind by the last one. Assigning the hook
         * raises it; {@link start} lowers it, having kept the hook only if it
         * was raised; {@link stop} clears both.
         */
        this._stepHookFresh = false;
        /** @type {Set<Function>} Told when a running walk ends, see {@link onEnd} */
        this._endListeners = new Set();
    }

    /**
     * Be told when a running walk ends, however it ends. Called after the call that ended it has returned, so a
     * walk that replaced it is already running by then.
     * @param {() => void} listener
     * @returns {() => void} Unsubscribe
     */
    onEnd(listener) {
        this._endListeners.add(listener);
        return () => this._endListeners.delete(listener);
    }

    /**
     * The reservation seam.
     *
     * Called once per step, with that step, immediately before the walk
     * navigates anywhere for it — early enough that a caller can reserve the
     * step's materials against the inventory ledger before the player is put in
     * front of the button that spends them. Set it to a function immediately
     * before {@link start}; it is called once each time a step is shown (again
     * when an arrow goes back to it), so it has to be safe to repeat, and a
     * throw from it is logged and does not stop the walk.
     *
     * Owned by ONE walk. The walk is a singleton three surfaces share and the
     * third of them — the ironcow queue walk — installs no hook at all, so a
     * hook that outlived its own walk would fire for somebody else's steps and
     * re-reserve a finished plan's materials against a bag it has no claim on
     * — restamping a claim the ledger's TTL was about to expire, and sizing it
     * against an inventory another walk is spending. So {@link stop} drops it
     * and {@link start} keeps only a hook installed since the last stop.
     * @type {((step: Object) => void)|null}
     */
    get onStepAboutToRun() {
        return this._stepHook;
    }

    set onStepAboutToRun(fn) {
        this._stepHook = typeof fn === 'function' ? fn : null;
        this._stepHookFresh = true;
    }

    /** Subscribe to the two messages the walk advances on, and to the switch that ends it. */
    initialize() {
        // A re-enable while an Iron Cow walk was keeping the listeners alive: they stay
        this._disablePending = false;
        if (this.isInitialized) return;
        // Two surfaces drive this one walk: the action panel's plan and the task
        // board's merged walk. Either setting on is a reason to be listening.
        if (!config.getSetting('craftingPlan_guidedWalk') && !config.getSetting('tasks_mergedCraftingWalk')) return;
        this._listen();
    }

    /**
     * Subscribe, whoever asked for the walk.
     *
     * Split from {@link initialize} because the settings gate above governs the
     * crafting plan's own two surfaces, and a walk started by a third — a panel
     * behind a setting of its own — must still advance and must still end on a
     * character switch. A walk that is running and not listening is a strip that
     * never moves.
     * @private
     */
    _listen() {
        if (this.isInitialized) return;
        this.isInitialized = true;

        const onActions = (data) => this._onActionsUpdated(data);
        webSocketHook.on('actions_updated', onActions);
        this.unregisterHandlers.push(() => webSocketHook.off('actions_updated', onActions));

        const onItems = () => this._onItemsUpdated();
        dataManager.on('items_updated', onItems);
        this.unregisterHandlers.push(() => dataManager.off?.('items_updated', onItems));

        // The plan, the counts and the inventory the walk is stepping through all
        // belong to the character that started it; none of them survive a switch.
        const onSwitch = () => this.stop('Character switched — the walk ended.');
        dataManager.on('character_switching', onSwitch);
        this.unregisterHandlers.push(() => dataManager.off?.('character_switching', onSwitch));
    }

    /**
     * What stands in the way of starting: the Open loot walk or the alchemy walk of an inventory tab. Each of them
     * refuses to start over this walk too. Reached through the bridge, since both import this module.
     * @returns {string} The line to show, or ''
     */
    blockedBy() {
        const loot = openLootWalk();
        if (loot?.active && !loot.finished) return 'Stop the Open loot walk first.';
        if (transmuteQueueWalk()?.active) return 'Stop the alchemy walk first.';
        return '';
    }

    /**
     * Whether a start must be turned down, saying why in the strip. Asked before anything is reserved for the walk.
     * @returns {boolean}
     */
    refuseStart() {
        const reason = this.blockedBy();
        if (!reason) return false;
        this.stop(reason);
        return true;
    }

    /**
     * Begin walking a set of steps.
     * @param {Array<Object>} steps - From {@link buildWalkSteps}
     * @param {Object} [options]
     * @param {string} [options.finalNote] - Said at the end of the walk (for example rows waiting behind one that never ends)
     * @param {(visited: Array<Object>) => Array<Object>} [options.replan] - The steps to follow the ones visited so
     *   far, asked for when a step is queued or skipped; each visited step must be left out
     * @param {(steps: Array<Object>, warn: string) => string} [options.endLine] - The end line, in place of the walk's own
     * @param {(step: Object) => string} [options.nothingLine] - Why the plan has no count for a step any more, in place
     *   of the walk's own line; '' when the caller has no reason of its own
     * @param {() => string} [options.standing] - A warning kept after the step's line while it applies, '' when it does not
     * @param {(steps: Array<Object>, line: string) => void} [options.onEnd] - Told once when this walk ends, however it
     *   ends, with its steps and its end line ('' for none). After the call that ended it has returned
     * @param {string} [starter] - Who started it. Crafting Plan's own surfaces take the default; the Iron Cow
     *   queue walk passes its own name, so turning Crafting Plan off does not end its walk
     * @returns {boolean} Whether a walk started
     */
    start(
        steps,
        starter = CRAFTING_PLAN_STARTER,
        { finalNote = '', replan = null, endLine = null, nothingLine = null, standing = null, onEnd = null } = {}
    ) {
        if (!Array.isArray(steps) || steps.length === 0) return false;
        if (this.refuseStart()) return false;
        // Someone wants this walk running: a deferred disable no longer applies
        this._disablePending = false;
        this._listen();
        // Captured across the reset below, and only when this walk's own caller
        // installed it: `stop()` drops the hook, and a caller that installs one
        // does so immediately before starting
        const hook = this._stepHookFresh ? this._stepHook : null;
        this.stop('');
        this._stepHook = hook;
        this._stepHookFresh = false;
        this.starter = starter;
        // What an earlier walk of the same array left on its steps is not this walk's
        for (const step of steps) for (const flag of WALK_FLAGS) delete step[flag];
        this.steps = steps;
        this.finalNote = finalNote;
        this.replan = replan;
        this.endLine = endLine;
        this.nothingLine = nothingLine;
        this.standing = standing;
        this.ended = onEnd;
        this.index = 0;
        this.active = true;
        this.message = '';
        this._runStep();
        return true;
    }

    /**
     * What the strip says when the last step is over: "complete" only for a full success. Steps that were skipped are
     * named and said not to be queued; a count warning and any note the caller asked for stay in view.
     * @param {string} warn - The last step's count warning, if any
     * @returns {string}
     * @private
     */
    _endMessage(warn) {
        if (this.endLine) return this.endLine(this.steps, warn);
        const names = [
            ...new Set(this.steps.filter((step) => step.skipped).map((step) => step.shortName || step.itemName)),
        ];
        const lead =
            names.length === 0
                ? 'Walk complete.'
                : `Walk finished: ${names.join(' and ')} ${names.length === 1 ? 'was' : 'were'} skipped, so ` +
                  `${names.length === 1 ? 'it is' : 'they are'} not queued.`;
        const queued = this.steps[this.steps.length - 1]?.done ? 'Queued ✓ ' : '';
        return `${queued}${lead}${warn ? ` ⚠ ${warn}` : ''}${this.finalNote ? ` ${this.finalNote}` : ''}`;
    }

    /** Leave this step undone and move to the next one still open. */
    skip() {
        if (!this.active) return;
        const step = this.currentStep();
        // Left undone on purpose: said at the end, because it is not queued. A gather already queued is
        const queued =
            step?.sourceActionHrid &&
            (step.gatherQueued ||
                [...this._queuedIdsFor(step.sourceActionHrid)].some((id) => !this.claimedRows.has(id)));
        if (step && !step.done) {
            if (queued) step.passed = true;
            else step.skipped = true;
        }
        this._advance();
    }

    /** Show the step before this one, leaving this one as it is. */
    back() {
        this._go(-1);
    }

    /** Show the step after this one, leaving this one as it is. */
    forward() {
        this._go(1);
    }

    /**
     * The nearest step in one direction that has anything to open.
     * @param {number} direction - -1 or 1
     * @returns {number} Its index, or -1
     * @private
     */
    _neighbor(direction) {
        for (let at = this.index + direction; at >= 0 && at < this.steps.length; at += direction) {
            if (!this.steps[at].unopenable) return at;
        }
        return -1;
    }

    /** @private */
    _go(direction) {
        if (!this.active) return;
        const to = this._neighbor(direction);
        if (to < 0) return;
        this._leave();
        this.index = to;
        this._runStep();
    }

    /** Drop whatever was still looking at or typing into the shown step's panel. @private */
    _leave() {
        this.timerRegistry.clearAll();
        this._alchemyTickNow = null;
        this._fillCleanup?.();
        this._fillCleanup = null;
        this._fillStep = null;
    }

    /**
     * End the walk, leaving the game exactly where it is.
     * @param {string} [message] - Why, shown in the strip; empty removes the strip
     */
    stop(message = '') {
        if (this.active && this._endListeners.size) {
            queueMicrotask(() => {
                for (const listener of [...this._endListeners]) {
                    try {
                        listener();
                    } catch (error) {
                        console.error('[CraftingPlanWalk] An end listener failed:', error);
                    }
                }
            });
        }
        const ended = this.active ? this.ended : null;
        this.ended = null;
        if (ended) {
            const steps = this.steps;
            queueMicrotask(async () => {
                try {
                    await ended(steps, message);
                } catch (error) {
                    console.error('[CraftingPlanWalk] The end callback failed:', error);
                }
            });
        }
        this.active = false;
        this.starter = null;
        this.steps = [];
        this.index = 0;
        this.reached = 0;
        this.claimedRows = new Set();
        this.buyTarget = 0;
        this.queuedBefore = new Set();
        this._alchemyTickNow = null;
        this._fillCleanup?.();
        this._fillCleanup = null;
        this._fillStep = null;
        this.finalNote = '';
        this.replan = null;
        this.endLine = null;
        this.nothingLine = null;
        this.standing = null;
        this.message = message;
        // The hook belonged to the walk that just ended; see its own comment
        this._stepHook = null;
        this._stepHookFresh = false;
        this.timerRegistry.clearAll();
        this._clearHighlight();
        if (message) this._render();
        else this._removeStrip();
        // A disable that was held back for another surface's walk completes when that walk ends
        if (this._disablePending) this._teardown();
    }

    /** The step the walk is currently standing on, or null. @returns {Object|null} */
    currentStep() {
        return this.active ? this.steps[this.index] || null : null;
    }

    /**
     * Open the game on the current step and pre-fill it. Presses nothing.
     * @private
     */
    _runStep() {
        const step = this.steps[this.index];
        if (!step) {
            this.stop('Walk complete.');
            return;
        }

        const first = !step.visited;
        step.visited = true;
        this.reached = Math.max(this.reached, this.index);
        if (first) {
            // A step starts unfinished and unwarned, whatever a previous walk of the same object left behind
            step.done = false;
            step.warn = '';
            step.queuedCount = undefined;
            step.getVerb = undefined;
            step.sourceActionHrid = null;
        }
        // A step's count may rest on one left open behind it, so it is asked for again then, as on a second showing
        const leftOpen = this.steps.some((other) => other !== step && other.visited && isOpen(other));
        if (!step.done && (!first || leftOpen)) this._recount(step);
        step.waiting = false;
        step.ready = false;

        // The seam: everything that must happen before the player is put in
        // front of this step's button happens here, once, ahead of the
        // navigation — a materials reservation above all.
        try {
            this.onStepAboutToRun?.(step);
        } catch (error) {
            console.error('[CraftingPlanWalk] The step hook failed:', error);
        }

        if (step.kind === 'buy') {
            // Measured before navigating: the target is what the player holds now
            // plus what this step buys, so a partial fill does not advance early.
            // Shown again it only comes down, when the stock was spent meanwhile
            const target = getInventoryCount(step.itemHrid) + step.count;
            if (first) step.buyTarget = target;
            else if (!step.done) step.buyTarget = Math.min(step.buyTarget, target);
            this.buyTarget = step.buyTarget;
            this.queuedBefore = new Set();
            if (!first) this._reopenSource(step);
            else if (!cannotBuy()) navigateToMarketplace(step.itemHrid);
            else if (!this._openSource(step)) return;
        } else {
            // Snapshotted before the player can press anything: only an action
            // id this step did not start with is their press on this step
            if (first) step.queuedBefore = this._queuedIdsFor(step.actionHrid, step.requiresItemHrid);
            this.queuedBefore = step.queuedBefore;
            // A queued step types nothing, so that nobody queues it a second time by habit
            if (step.done || step.nothingNow) this._openWithoutCount(step);
            // Nothing is opened or typed while the upgrade item is not in the bag: a press then queues nothing
            else if (!upgradeHeld(step)) step.waiting = true;
            else if (!this._openCraft(step)) return;
        }

        this._armIdleTimeout();
        this._render();
    }

    /**
     * An open step takes its count from the plan as it is now, when the walk has one to ask: shown again, or first
     * shown with another left open. Steps the plan now puts before it, which nobody has visited, are not counted on:
     * they will be queued after it.
     * @param {Object} step
     * @private
     */
    _recount(step) {
        if (!this.replan) return;
        let fresh = null;
        try {
            const others = this.steps.slice(0, this.reached + 1).filter((other) => other !== step);
            const planned = this.replan(others);
            const at = planned.findIndex((other) => other.key === step.key);
            fresh = planned[at];
            if (at > 0) {
                const alone = this.replan([...others, ...planned.slice(0, at)]);
                fresh = alone.find((other) => other.key === step.key);
            }
        } catch (error) {
            console.error('[CraftingPlanWalk] The step could not be worked out again:', error);
        }
        // An old count is not offered
        step.nothingNow = !fresh;
        step.nothingLine = fresh ? '' : this.nothingLine?.(step) || '';
        if (!fresh) return;
        // A gathering step's items go with its count: its label and the end line are worded from them
        const { count, actions, label, perCraft, upgradeItemHrid, itemName, gather } = fresh;
        Object.assign(step, { count, actions, label, perCraft, upgradeItemHrid, itemName, gather });
    }

    /**
     * Open a step's action, and its alchemy item when one is held, typing nothing. A failure leaves the panel as
     * it is: nothing has to be pressed there.
     * @param {Object} step
     * @private
     */
    _openWithoutCount(step) {
        if (step.requiresItemHrid && step.alchemyType && getInventoryCount(step.requiresItemHrid) > 0) {
            if (navigateToAlchemyItem(step.requiresItemHrid, step.alchemyType).opened) {
                this._selectTab(step);
                return;
            }
        }
        navigateToAction(step.actionHrid);
        // A count may come to it while it is shown, and must not go over one typed meanwhile
        if (!step.done) this._watchTyping(step);
    }

    /**
     * A material step shown again: the same place, with no count for one already queued or done.
     * @param {Object} step
     * @private
     */
    _reopenSource(step) {
        if (!step.sourceActionHrid) {
            if (!cannotBuy()) navigateToMarketplace(step.itemHrid);
            return;
        }
        const added = [...this._queuedIdsFor(step.sourceActionHrid)].some(
            (id) => !step.sourceQueuedBefore.has(id) && !this.claimedRows.has(id)
        );
        step.alreadyQueued = Boolean(step.gatherQueued || added);
        navigateToAction(step.sourceActionHrid);
        if (!step.done && !step.alreadyQueued) this._prefillSoon(step);
    }

    /**
     * Open a craft step's action and type its count.
     * @param {Object} step
     * @returns {boolean} False when the game could not be opened and the walk ended
     * @private
     */
    _openCraft(step) {
        step.needsPick = Boolean(step.upgradeItemHrid) && bagLevels(step.upgradeItemHrid)[0] !== 0;
        let opened = false;
        if (step.requiresItemHrid && step.alchemyType) {
            // Alchemy is one action for every item: the game's own item-menu handler opens it with the item
            // already in the slot (when it is in the bag), and the tab is then chosen by position. Both are
            // navigation; the press that queues the row stays the player's.
            step.itemSelected = false;
            step.itemAbsent = getInventoryCount(step.requiresItemHrid) <= 0;
            step.slotNote = '';
            step.warn = '';
            // An item that is not in the bag cannot be offered by the game: only the action is opened, and
            // the item is chosen as soon as it arrives
            if (!step.itemAbsent) {
                opened = navigateToAlchemyItem(step.requiresItemHrid, step.alchemyType).opened;
                if (opened) this._selectTab(step);
            }
            this._watchAlchemyItem(step, opened);
        }
        if (!opened && !navigateToAction(step.actionHrid)) {
            this.stop('The game could not be opened on the next step.');
            return false;
        }
        this._prefillSoon(step);
        return true;
    }

    /**
     * A material step for a character that cannot buy: open its gathering action, else pass over it with one line.
     * @param {Object} step
     * @returns {boolean} False when the walk moved past the step
     * @private
     */
    _openSource(step) {
        const source = leafSource(step.itemHrid);
        step.getVerb = source.verb;
        step.where = source.where;
        if (source.actionHrid && navigateToAction(source.actionHrid)) {
            step.sourceActionHrid = source.actionHrid;
            step.sourceQueuedBefore = this._queuedIdsFor(source.actionHrid);
            step.actions = gatherActions(source.actionHrid, step.itemHrid, step.count);
            this._prefillSoon(step);
            return true;
        }
        const from = source.where ? ` (${source.where})` : '';
        const line = `Skipped ${step.itemName}: get it yourself${from}.`;
        step.skipped = true;
        step.unopenable = true;
        this._advance([step.lead, line].filter(Boolean).join(' '));
        return false;
    }

    /** Choose the step's alchemy tab by position, for as long as the step is the current one. @private */
    _selectTab(step) {
        selectAlchemyTab(step.alchemyType, this.timerRegistry.scheduleTimeout, () => {
            return this.active && this.steps[this.index] === step;
        });
    }

    /**
     * Keep the right item in the alchemy slot for as long as the step waits.
     *
     * The slot is read back (`href` and `xlink:href`), and the step says "in the slot" only when it was read
     * showing the item. The handler is re-asserted, bounded, when the slot or the tab is not right, and again if it
     * changes while the step waits (the game re-picks the slot when a row starts running). An item that is not in
     * the bag cannot be offered, so nothing is asserted until it arrives, and then it is chosen at once.
     * Navigation only: nothing is pressed.
     *
     * @param {Object} step
     * @param {boolean} openedAlready - The first assertion was made by `_runStep`
     * @private
     */
    _watchAlchemyItem(step, openedAlready) {
        let runAttempts = openedAlready ? 1 : 0;
        let totalAttempts = openedAlready ? 1 : 0;
        // The short window in which the walk may put the item right: right after the step starts, and again right
        // after the item arrives in the bag. Outside it the player is in charge of the panel.
        let assertUntil = Date.now() + ALCHEMY_ASSERT_WINDOW_MS;
        const current = () => this.active && this.steps[this.index] === step && !step.done;

        /** One look at the slot and the tab; may put the item right, only inside the window. @returns {boolean} ready */
        const look = () => {
            const held = getInventoryCount(step.requiresItemHrid) > 0;
            const tab = readAlchemyTabType();
            const shown = selectedItemHrid(document);
            const ready = shown === step.requiresItemHrid && (tab === null || tab === step.alchemyType);
            const before = `${step.itemSelected}|${step.itemAbsent}|${step.slotNote}`;
            if (ready) {
                step.itemSelected = true;
                step.itemAbsent = false;
                step.slotNote = '';
                runAttempts = 0;
            } else {
                step.itemSelected = false;
                step.itemAbsent = !held;
                const mayAssert =
                    held &&
                    Date.now() <= assertUntil &&
                    runAttempts < ALCHEMY_ATTEMPTS_PER_RUN &&
                    totalAttempts < ALCHEMY_ATTEMPTS_TOTAL;
                if (mayAssert) {
                    runAttempts++;
                    totalAttempts++;
                    navigateToAlchemyItem(step.requiresItemHrid, step.alchemyType);
                    this._selectTab(step);
                    step.slotNote = '';
                } else if (held) {
                    // The player is in charge now: say what the panel shows, and leave it alone
                    const wrongTab = tab !== null && tab !== step.alchemyType;
                    const otherItem = shown && shown !== step.requiresItemHrid;
                    const otherName = otherItem ? dataManager.getItemDetails?.(shown)?.name || 'another item' : '';
                    step.slotNote = wrongTab
                        ? `the ${tab} tab is open, not ${step.alchemyType}`
                        : otherItem
                          ? `the slot shows ${otherName}`
                          : shown
                            ? ''
                            : 'the alchemy panel is not showing this item';
                }
            }
            if (before !== `${step.itemSelected}|${step.itemAbsent}|${step.slotNote}`) this._render();
            return ready;
        };

        // One chain of timers per step. An items_updated only looks now: it adds no timer and refills no budget.
        const tick = () => {
            if (!current()) return;
            const ready = look();
            this.timerRegistry.scheduleTimeout(tick, ready ? ALCHEMY_WATCH_MS : ALCHEMY_RETRY_MS);
        };
        this._alchemyTickNow = () => {
            if (!current() || step.itemSelected) return;
            // The item has just arrived in the bag: a fresh short window to choose it, nothing more is refilled
            if (step.itemAbsent && getInventoryCount(step.requiresItemHrid) > 0) {
                assertUntil = Date.now() + ALCHEMY_ASSERT_WINDOW_MS;
            }
            look();
        };
        this.timerRegistry.scheduleTimeout(tick, ALCHEMY_SETTLE_MS);
    }

    /**
     * Type the step's action count into the game's own count box, once the panel
     * the game navigated to is confirmed to be the step's own.
     *
     * Re-verified rather than assumed: navigation is asynchronous and the player
     * may have moved on themselves, and a count typed into somebody else's panel
     * is a count the player did not ask for.
     * @param {Object} step
     * @private
     */
    _prefillSoon(step) {
        if (!(step.actions > 0)) return;
        // Read each time: a late reply for another step can change it while this one is shown
        const figure = () => String(step.actions);
        let retries = 0;
        let lastInput = null;
        let writes = 0;
        let written = null;
        // The value in the box when last looked at (after our write): any other change is not ours
        let observed = null;
        step.countFilled = false;
        this._watchTyping(step);
        this._fillStep = step;

        const setFilled = (value) => {
            if (step.countFilled === value) return;
            step.countFilled = value;
            this._render();
        };

        const tryFill = () => {
            if (!this.active || this.steps[this.index] !== step || step.done) return;

            let input = null;
            if (step.alchemyType) {
                // Alchemy is one panel for every tab and item, so it is the step's own when the tab and the
                // item in the slot are, not by an action hrid the panel does not carry
                const panel =
                    document.querySelector(GAME.SKILL_ACTION_DETAIL_ALCHEMY) ||
                    document.querySelector(GAME.SKILL_ACTION_DETAIL);
                const tab = readAlchemyTabType();
                const ready =
                    panel &&
                    selectedItemHrid(document) === step.requiresItemHrid &&
                    (tab === null || tab === step.alchemyType);
                input = ready ? findActionInput(panel) : null;
            } else {
                const panel = document.querySelector(GAME.SKILL_ACTION_DETAIL);
                if (panel && resolveDetailPanel(panel)?.actionHrid === (step.actionHrid || step.sourceActionHrid)) {
                    input = findActionInput(panel);
                }
            }

            // The same box showing something the walk did not write — the game's ∞ toggle, a quick button, typing
            // without an input event — is the player's choice: filling stops for this step
            if (input && input === lastInput && observed !== null && input.value !== observed) {
                step.playerEdited = true;
            }
            if (input && step.playerEdited) {
                setFilled(input.value === figure());
                return;
            }
            if (input && !step.playerEdited) {
                // Written through React's own setter, and again whenever the box is a new element (the form
                // remounted) or no longer shows the figure; then read back: "filled" is only said if it shows it
                // A step with nothing to queue is only watched, for a figure typed before a count comes back to it
                if (input !== lastInput || written !== figure()) writes = 0;
                written = figure();
                const differs = input !== lastInput || input.value !== figure();
                if (!step.nothingNow && !step.waiting && differs && writes < COUNT_WRITES_PER_BOX) {
                    writes++;
                    setReactInputValue(input, step.actions, { focus: false });
                }
                lastInput = input;
                observed = input.value;
                setFilled(input.value === figure());
            } else if (!input) {
                lastInput = null;
                setFilled(false);
            }

            // Keep watching for as long as the step waits, so a remount that clears the box is filled again;
            // the first look gives up after a bounded wait for a panel that never comes
            if (input || step.requiresItemHrid || ++retries < NAV_RETRY_LIMIT) {
                const wait = step.countFilled
                    ? ALCHEMY_WATCH_MS
                    : step.requiresItemHrid
                      ? ITEM_WAIT_POLL_MS
                      : NAV_SETTLE_MS;
                this.timerRegistry.scheduleTimeout(tryFill, wait);
            } else {
                this._fillStep = null;
            }
        };

        this.timerRegistry.scheduleTimeout(tryFill, NAV_SETTLE_MS);
    }

    /**
     * The player typing in the count box is theirs: a trusted input event there ends our filling for good. (Our own
     * writes are synthetic, so they never count as the player's.)
     * @param {Object} step
     * @private
     */
    _watchTyping(step) {
        step.playerEdited = false;
        const onInput = (event) => {
            if (event.isTrusted && event.target?.closest?.('[class*="maxActionCountInput"]')) step.playerEdited = true;
        };
        document.addEventListener('input', onInput, true);
        this._fillCleanup = () => document.removeEventListener('input', onInput, true);
    }

    /**
     * The ids of the actions already queued for one action hrid.
     * @param {string} actionHrid
     * @param {string|null} [requiresItemHrid] - For an action that is chosen by item
     * @returns {Set<*>}
     * @private
     */
    _queuedIdsFor(actionHrid, requiresItemHrid = null) {
        const rows = dataManager.getCurrentActions?.() || [];
        return new Set(
            rows
                .filter(
                    (row) =>
                        row?.actionHrid === actionHrid &&
                        (!requiresItemHrid || parseItemHash(row.primaryItemHash).itemHrid === requiresItemHrid)
                )
                .map((row) => row.id)
        );
    }

    /**
     * A craft step is done when the server says an action the step named has
     * been ADDED to the queue. Any other `actions_updated` — a completion
     * elsewhere, somebody else's queue edit — names other actions and moves
     * nothing.
     *
     * Added, not merely present: `endCharacterActions` carries existing actions
     * alongside new ones, so a step whose action was already in the queue when
     * the step began (the player queued some of it themselves, or is running it
     * right now) matched on the first queue event of any kind and skipped
     * itself, unpressed and uncrafted. Only an id the step did not start with
     * is the player's press.
     *
     * The shown step is asked first, then the other steps already visited: the answer to a press can arrive after
     * the player has moved on to another step. Each row is credited once.
     *
     * @param {Object} data - The `actions_updated` payload
     * @private
     */
    _onActionsUpdated(data) {
        const step = this.currentStep();
        // A gather step's line follows its queued row (one with no count says so)
        // And a standing warning follows the whole queue
        if (this.standing || (step?.sourceActionHrid && !step.done)) this._render();
        if (!step) return;
        const rows = data?.endCharacterActions;
        if (!Array.isArray(rows)) return;

        const others = this.steps.slice(0, this.reached + 1).filter((other) => other !== step && other.visited);
        // Each row is one material step's, the shown one first: several can share a gathering spot
        for (const gather of [step, ...others].filter((other) => other.sourceActionHrid && !other.done)) {
            const added = rows.find(
                (row) =>
                    row?.actionHrid === gather.sourceActionHrid &&
                    !gather.sourceQueuedBefore?.has(row.id) &&
                    !this.claimedRows.has(row.id)
            );
            if (!added) continue;
            gather.gatherQueued = true;
            this.claimedRows.add(added.id);
        }

        const crafts = [step, ...others.filter(isOpen), ...others.filter((other) => !isOpen(other))];
        let credited = false;
        for (const craft of crafts) {
            if (craft.kind !== 'craft' || craft.unopenable) continue;
            const before = craft === step ? this.queuedBefore : craft.queuedBefore;
            const added = rows.find((row) => this._isRowFor(craft, row, before));
            if (!added) continue;
            // One row is one step's: no step visited so far takes it again
            for (const other of [step, ...others]) other.queuedBefore?.add(added.id);
            this.queuedBefore.add(added.id);
            if (craft === step) credited = true;
            this._creditRow(craft, added);
            if (!this.active) return;
        }
        if (!credited && step.kind === 'craft' && !step.done) this._noteOtherRows(step, rows);
    }

    /**
     * Whether a queued row is a press on this step.
     * @private
     */
    _isRowFor(step, row, queuedBefore) {
        return (
            row?.actionHrid === step.actionHrid &&
            !queuedBefore?.has(row.id) &&
            // With only an enhanced copy held, a row for any other copy is one the game will not run
            (!step.needsPick || this._usesHeldCopy(step, row)) &&
            // One alchemy action covers every item in the game, so the action
            // alone does not say this step was the one pressed.
            (!step.requiresItemHrid || parseItemHash(row.primaryItemHash).itemHrid === step.requiresItemHrid)
        );
    }

    /**
     * Say what a row that did not count for the shown step was.
     * @private
     */
    _noteOtherRows(step, rows) {
        // What the queue will make may have changed
        if (step.waiting) this._render();
        const unheld = rows.find(
            (row) =>
                step.needsPick &&
                row?.actionHrid === step.actionHrid &&
                !this.queuedBefore.has(row.id) &&
                !this._usesHeldCopy(step, row)
        );
        if (unheld) {
            step.unheldWarn = `That row uses no ${upgradeName(step)} you hold; remove it and pick yours`;
            step.warn = step.unheldWarn;
            this._render();
        }
        // A row for this action but another item is not this step's press; say what happened
        const other = rows.find(
            (row) =>
                row?.actionHrid === step.actionHrid &&
                !this.queuedBefore.has(row.id) &&
                step.requiresItemHrid &&
                row.primaryItemHash
        );
        if (other) {
            const { itemHrid: hrid } = parseItemHash(other.primaryItemHash);
            const name = (hrid && dataManager.getItemDetails?.(hrid)?.name) || 'another item';
            step.warn = `${name} was queued instead of ${step.itemName}; it does not count for this step`;
            this._render();
        }
    }

    /**
     * Take a new row as this step's: the step is done, or one already done has more queued.
     * @param {Object} step
     * @param {Object} added - The row
     * @private
     */
    _creditRow(step, added) {
        const kept = added.hasMaxCount ? Number(added.maxCount) : null;
        if (step.done) {
            step.queuedCount = kept === null || step.queuedCount === null ? null : (step.queuedCount || 0) + kept;
            this._render();
            return;
        }
        // The row that counts is here: the warning about the one that did not is over
        if (step.warn && step.warn === step.unheldWarn) step.warn = '';
        // A step that asks for it is checked against what the server kept: a server cap would otherwise
        // leave the queue quietly short of what was typed
        if (step.unlimited) {
            // A Repeat ∞ step is checked for what it is: no count on the row
            if (added.hasMaxCount) {
                step.warn =
                    `It was queued with a count of ${formatWithSeparator(Number(added.maxCount))} instead of ` +
                    'Repeat ∞, so it will stop short. Walk it again to queue the rest';
            }
        } else if (step.verifyCount && !step.nothingNow) {
            // More than was typed is the player's own figure; the Queued line says it
            const typed = formatWithSeparator(step.count);
            if (kept === null) {
                step.warn = `Queued with no count, not the ${typed} filled in, so it will not stop by itself.`;
            } else if (kept < step.count) {
                const queued = formatWithSeparator(kept);
                step.warn = `${queued} queued, not the ${typed} filled in, so later steps may run short.`;
            }
        }
        // What the server kept, for a caller's end line: null for a row with no count
        step.queuedCount = kept;
        step.nothingNow = false;
        this._finishStep(step);
    }

    /**
     * Whether a queued row names an upgrade copy that is in the bag.
     * @private
     */
    _usesHeldCopy(step, row) {
        const { itemHrid, level } = parseItemHash(row.primaryItemHash);
        return itemHrid === step.upgradeItemHrid && bagLevels(itemHrid).includes(level);
    }

    /**
     * A step has been queued (or bought). The walk does NOT move on: the next step opens, selects and fills only
     * when the player presses Next, so one press of theirs is one thing the game does. With no step left open the
     * walk ends in a Done state. Any count warning stays on the finished step rather than being lost.
     * @param {Object} step - The shown one, or another whose row or item has arrived
     * @private
     */
    _finishStep(step) {
        const shown = step === this.currentStep();
        step.done = true;
        step.skipped = false;
        if (shown) {
            this._leave();
            this._clearHighlight();
        } else if (step.warn) {
            step.unseenWarn = true;
        }
        this._replanRest();
        if (!shown) this._refreshShown();
        // A skipped step being looked at again is open until the player moves on
        const open = (other, at) => isOpen(other) || (!shown && at === this.index && !other.done);
        if (!this.steps.some(open)) {
            this.stop(this._endMessage(this._endWarn(step)));
            return;
        }
        if (shown) this._armIdleTimeout();
        this._render();
    }

    /**
     * What the shown step's count rests on has changed, so a walk that plans again works it out once more. A running
     * fill takes the new figure by itself; a step that had nothing to type starts one.
     * @private
     */
    _refreshShown() {
        const step = this.currentStep();
        if (!this.replan || !step?.visited || step.done || step.kind !== 'craft') return;
        const before = `${step.count}|${step.actions}|${step.nothingNow}`;
        const hadNothing = Boolean(step.nothingNow);
        this._recount(step);
        if (before === `${step.count}|${step.actions}|${step.nothingNow}`) return;
        step.countFilled = false;
        // As on showing it: nothing is typed while the upgrade item is not in the bag
        if (step.nothingNow) step.waiting = false;
        else if (hadNothing && !upgradeHeld(step)) step.waiting = true;
        if (this._fillStep !== step && !step.nothingNow && !step.waiting && !step.playerEdited) {
            this._fillCleanup?.();
            this._prefillSoon(step);
        }
        this._armIdleTimeout();
    }

    /**
     * What the caller plans from has changed (a target edited, an item bought instead of made): the shown step and the
     * ones not yet visited are worked out again. The shown step stays, whatever its count becomes.
     */
    refresh() {
        const step = this.currentStep();
        if (!step || !this.replan) return;
        this._refreshShown();
        // As at the start of the walk, the steps that follow count on the shown one being queued
        this._replanRest(step.done ? null : step);
        this._render();
    }

    /** The warnings the end line keeps: the last step's, and those of steps credited while not shown. @private */
    _endWarn(last) {
        const unseen = this.steps.filter((step) => step !== last && step.unseenWarn).map((step) => step.warn);
        return [last?.done ? last.warn : '', ...unseen].filter(Boolean).join(' ⚠ ');
    }

    /**
     * The player's press on Next: open the following step. Ignored unless the current step is finished, so a
     * double press cannot skip one (the second press finds an unfinished step).
     */
    next() {
        if (!this.active) return;
        const step = this.currentStep();
        if (step?.waiting && !step.done) {
            if (!upgradeHeld(step)) return;
            step.waiting = false;
            this.timerRegistry.clearAll();
            if (!this._openCraft(step)) return;
            this._armIdleTimeout();
            this._render();
            return;
        }
        if (!step?.done) return;
        this._advance();
    }

    /**
     * A buy step is done when the item is actually held. Reading the count back
     * rather than trusting the purchase means a cancelled or partial buy leaves
     * the walk where it was.
     * @private
     */
    _onItemsUpdated() {
        const step = this.currentStep();
        if (!step) return;
        // A purchase made for a step the player has moved on from still counts for it
        for (const other of this.steps.slice(0, this.reached + 1)) {
            if (other === step || other.kind !== 'buy' || other.done) continue;
            if (!(getInventoryCount(other.itemHrid) >= other.buyTarget)) continue;
            this._finishStep(other);
            if (!this.active) return;
        }
        if (step?.alchemyType && step.itemAbsent) this._alchemyTickNow?.();
        // The upgrade item has arrived: the step says so and offers Next. Only that press opens the craft
        if (step?.waiting && !step.done) {
            const ready = upgradeHeld(step);
            // The player's wait starts again from here
            if (ready && !step.ready) {
                this.timerRegistry.clearAll();
                this._armIdleTimeout();
            }
            step.ready = ready;
            this._render();
            return;
        }
        if (!step || step.kind !== 'buy' || step.done) return;
        if (getInventoryCount(step.itemHrid) < this.buyTarget) return;
        this._finishStep(step);
    }

    /**
     * Go to the next step still open: the first after this one, else the first before it. With none the walk ends.
     * @param {string} [lead] - Said before the line of the step gone to, or with the end line
     * @private
     */
    _advance(lead = '') {
        this._leave();
        this._replanRest();
        const left = this.steps[this.index];
        let next = this.steps.findIndex((step, at) => at > this.index && isOpen(step));
        if (next < 0) next = this.steps.findIndex((step, at) => at < this.index && isOpen(step));
        if (next < 0) {
            if (lead) this.finalNote = [lead, this.finalNote].filter(Boolean).join(' ');
            // A step queued short keeps its warning in the end line
            this.stop(this._endMessage(this._endWarn(left)));
            return;
        }
        if (lead) this.steps[next].lead = [lead, this.steps[next].lead].filter(Boolean).join(' ');
        this.index = next;
        this._runStep();
    }

    /**
     * Replace the steps not yet visited with the caller's fresh ones, when it gave a way to make them. A
     * failure leaves none: an old count is not offered.
     * @param {Object|null} [open] - A visited step the fresh ones may count on, because it is still to be queued
     * @private
     */
    _replanRest(open = null) {
        if (!this.replan) return;
        const visited = this.steps.slice(0, this.reached + 1);
        let rest = [];
        try {
            const listed = new Set(visited.map((step) => step.key));
            // One action is never two steps
            rest = this.replan(visited.filter((step) => step !== open)).filter((step) => !listed.has(step.key));
        } catch (error) {
            console.error('[CraftingPlanWalk] The remaining steps could not be worked out:', error);
        }
        this.steps.splice(this.reached + 1, Infinity, ...rest);
    }

    /**
     * End a walk nobody is watching any more.
     * @private
     */
    _armIdleTimeout() {
        this.timerRegistry.cancelTimeout(this._idleTimer);
        this._idleTimer = this.timerRegistry.scheduleTimeout(() => {
            // A long craft is not a player who walked away: the walk waits for the queue before counting again
            const current = this.steps[this.index];
            const waitingOnQueue = [current, ...this.steps.slice(0, this.reached + 1)].some(
                (step) => step && isOpen(step) && step.waiting && waitingLine(step).startsWith('Waiting')
            );
            if (waitingOnQueue || this._hasStepQueued()) this._armIdleTimeout();
            else this.stop('The walk ended after a long wait on one step.');
        }, IDLE_TIMEOUT_MS);
    }

    /**
     * Whether a step reached so far is in the action queue, running or waiting.
     * @returns {boolean}
     * @private
     */
    _hasStepQueued() {
        return this.steps
            .slice(0, this.reached + 1)
            .some((step) =>
                step.kind === 'craft'
                    ? this._queuedIdsFor(step.actionHrid, step.requiresItemHrid).size
                    : step.sourceActionHrid && this._queuedIdsFor(step.sourceActionHrid).size
            );
    }

    // === Strip ===

    /**
     * The strip is fixed to the page rather than seated in the plan section: the
     * walk's whole job is to navigate away from the panel that plan was drawn
     * on, and a strip living inside it would go with the first step.
     * @private
     */
    _strip() {
        let strip = document.getElementById(STRIP_ID);
        if (strip) return strip;

        strip = document.createElement('div');
        strip.id = STRIP_ID;
        const mobile = this._mobile();
        // Fixed, and placed by script (never by a centering transform) so it can be dragged and clamped. Full
        // width and not draggable on a phone; the label wraps rather than hiding the figure it asks for.
        strip.style.cssText = `
            position: fixed; z-index: ${STRIP_Z}; display: flex; align-items: center; gap: ${mobile ? 6 : 10}px;
            ${mobile ? 'left: 8px; right: 8px;' : 'max-width: min(760px, calc(100vw - 24px));'}
            padding: 6px 12px; box-sizing: border-box;
            border: ${GAME_FRAME.border}; border-radius: 14px;
            background: ${GAME_FRAME.background}; color: ${GAME_COLORS.text};
            font-size: 0.85em; box-shadow: ${GAME_FRAME.boxShadow};
        `;

        if (!mobile) {
            // A clear handle, not hover-only: a grip glyph with a label for assistive tech
            const handle = document.createElement('span');
            handle.dataset.role = 'handle';
            handle.textContent = '⠿';
            handle.title = 'Drag to move. Double-click to put it back.';
            handle.setAttribute('aria-label', 'Move the walk bar');
            handle.style.cssText =
                'cursor: grab; user-select: none; padding: 2px 6px; margin: -2px 0 -2px -6px; font-size: 1.3em;' +
                'line-height: 1; color: ' +
                GAME_COLORS.text +
                '; opacity: 0.85; flex-shrink: 0;';
            strip.appendChild(handle);
        }

        const arrows = document.createElement('span');
        arrows.dataset.role = 'arrows';
        arrows.style.cssText = 'display: none; gap: 4px; flex-shrink: 0;';
        for (const [role, glyph, name, onClick] of [
            ['back', '‹', 'Go to the previous step', () => this.back()],
            ['forward', '›', 'Go to the next step, leaving this one open', () => this.forward()],
        ]) {
            const arrow = this._stripButton(glyph, onClick);
            arrow.dataset.role = role;
            arrow.title = name;
            arrow.setAttribute('aria-label', name);
            arrow.style.fontSize = '1.1rem';
            arrows.appendChild(arrow);
        }
        strip.appendChild(arrows);

        const label = document.createElement('span');
        label.dataset.role = 'label';
        label.style.cssText = 'min-width: 0; overflow-wrap: anywhere; white-space: normal; line-height: 1.25;';
        strip.appendChild(label);

        const next = this._stripButton('Next', () => this.next());
        next.dataset.role = 'next';
        next.hidden = true;
        strip.appendChild(next);

        const skip = this._stripButton('Skip', () => this.skip());
        skip.dataset.role = 'skip';
        strip.appendChild(skip);

        const stop = this._stripButton('Stop', () => this.stop(''));
        stop.dataset.role = 'stop';
        strip.appendChild(stop);

        markToolashaSurface(strip, 'panel');
        // A bar taken off the page by someone else leaves its listeners behind
        this._stripCleanup?.();
        document.body.appendChild(strip);
        this._placeStrip(strip, mobile);
        return strip;
    }

    /** Phone-sized and touch-driven? Never throws: an unreadable setting means a desktop. @private */
    _mobile() {
        try {
            return Boolean(isMobileMode());
        } catch {
            return false;
        }
    }

    /**
     * Put the bar where the player is already looking and make it movable.
     *
     * Default: top centre, just under the game's header. A saved position (the shared panel-geometry record)
     * replaces it; a resize or a smaller window pulls it back on screen; a double-click on the handle puts it back
     * to the default and forgets the saved spot. On a phone it is full width, not draggable, and sits at the bottom
     * above the phone's own bar, clear of the header and the queue controls under it. The z-order is the shared
     * floating-panel one.
     * @param {HTMLElement} strip
     * @param {boolean} mobile
     * @private
     */
    _placeStrip(strip, mobile) {
        const cleanups = [];
        // Above every panel, also one opened or raised during the walk: it keeps its own place in the stack
        registerFloatingPanel(strip, { managedZ: false });
        cleanups.push(() => unregisterFloatingPanel(strip));

        const header = document.querySelector('[class*="Header_header"]');
        const defaultTop = Math.round((header?.getBoundingClientRect().bottom || 48) + 8);
        const applyDefault = () => {
            if (mobile) {
                strip.style.top = 'auto';
                strip.style.bottom = 'calc(env(safe-area-inset-bottom, 0px) + 64px)';
                return;
            }
            const width = strip.getBoundingClientRect().width || 0;
            strip.style.right = 'auto';
            strip.style.bottom = 'auto';
            strip.style.top = `${defaultTop}px`;
            strip.style.left = `${Math.max(8, Math.round((window.innerWidth - width) / 2))}px`;
        };
        applyDefault();
        this._keepClear = () => keepWindowClear(strip, { dock: mobile ? null : applyDefault });
        this._clearance = this._keepClear();
        cleanups.push(() => {
            this._clearance?.release();
            this._clearance = null;
            this._keepClear = null;
        });
        if (mobile) {
            this._stripCleanup = () => cleanups.forEach((fn) => fn());
            return;
        }

        const handle = strip.querySelector('[data-role="handle"]');
        const keepOnScreen = () => clampPanelToViewport(strip, STRIP_MIN);
        window.addEventListener('resize', keepOnScreen);
        cleanups.push(() => window.removeEventListener('resize', keepOnScreen));

        // The saved spot, if any, replaces the default once storage answers (unless the player has already moved it)
        restoreStripPosition(strip);

        const detach = makeDraggable(strip, handle, ({ left, top }) => {
            if (this._clearance?.refusesSpot()) return;
            saveStripPosition({ left: parseFloat(left), top: parseFloat(top) });
        });
        cleanups.push(detach);

        const reset = () => {
            applyDefault();
            forgetStripPosition();
        };
        handle.addEventListener('dblclick', reset);
        cleanups.push(() => handle.removeEventListener('dblclick', reset));

        this._stripCleanup = () => cleanups.forEach((fn) => fn());
    }

    /** @private */
    _stripButton(text, onClick) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        styleGameButton(button, 'quiet', true);
        button.style.flexShrink = '0';
        if (hasCoarsePointer() || this._mobile()) Object.assign(button.style, { minWidth: '32px', minHeight: '32px' });
        button.addEventListener('click', onClick);
        return button;
    }

    /** @private */
    _removeStrip() {
        document.documentElement?.removeAttribute('data-mwi-walk-buying');
        // Listeners (drag, resize, z-order) go with the bar
        this._stripCleanup?.();
        this._stripCleanup = null;
        document.getElementById(STRIP_ID)?.remove();
    }

    /** @private */
    _render() {
        if (typeof document === 'undefined') return;

        // Other rows with a Next of their own step aside while this walk is buying
        const current = this.steps[this.index];
        const buying = this.active && current?.kind === 'buy' && !current.getVerb;
        document.documentElement?.toggleAttribute('data-mwi-walk-buying', Boolean(buying));

        if (!this.active) {
            if (!this.message) {
                this._removeStrip();
                return;
            }
            const strip = this._strip();
            const label = strip.querySelector('[data-role="label"]');
            label.textContent = this.message;
            strip.querySelector('[data-role="arrows"]').style.display = 'none';
            strip.querySelector('[data-role="skip"]').hidden = true;
            strip.querySelector('[data-role="next"]').hidden = true;
            strip.querySelector('[data-role="stop"]').textContent = 'Dismiss';
            // Only Dismiss is left to press: the window has its full size back
            this._clearance?.release();
            this._clearance = null;
            return;
        }

        const step = this.steps[this.index];
        const strip = this._strip();
        // The bar of a walk that ended may still be up
        this._clearance ??= this._keepClear?.();
        const standing = this.standing?.();
        step.unseenWarn = false;
        strip.querySelector('[data-role="arrows"]').style.display = this.steps.length > 1 ? 'inline-flex' : 'none';
        for (const [role, direction] of [
            ['back', -1],
            ['forward', 1],
        ]) {
            const arrow = strip.querySelector(`[data-role="${role}"]`);
            arrow.disabled = this._neighbor(direction) < 0;
            arrow.style.opacity = arrow.disabled ? '0.4' : '';
            arrow.style.cursor = arrow.disabled ? 'default' : 'pointer';
        }
        strip.querySelector('[data-role="label"]').textContent =
            `${step.lead ? `${step.lead} ` : ''}Step ${this.index + 1} of ${this.steps.length}: ` +
            (step.waiting && !step.done
                ? `${waitingLine(step)} (then craft ${formatWithSeparator(shownCount(step))} ${step.itemName})`
                : pickLine(step) + stepLabel(step) + endlessGatherNote(step)) +
            (standing ? ` ⚠ ${standing}` : '');
        strip.querySelector('[data-role="skip"]').hidden = false;
        strip.querySelector('[data-role="next"]').hidden = !(step.done || (step.waiting && upgradeHeld(step)));
        strip.querySelector('[data-role="stop"]').textContent = 'Stop';
        this._highlight(step.key);
        if (!this._mobile()) clampPanelToViewport(strip, STRIP_MIN);
        // A longer or shorter line changes the bar's height
        this._clearance?.update();
    }

    /**
     * Mark the current step's row in whichever plan tree is on the page. The tree
     * belongs to the panel the plan was drawn on, so once the walk navigates away
     * there is nothing to mark — which is correct, not a miss.
     * @param {string} key
     * @private
     */
    _highlight(key) {
        this._clearHighlight();
        for (const row of document.querySelectorAll(`[${WALK_KEY_ATTRIBUTE}="${key}"]`)) {
            row.classList.add(CURRENT_CLASS);
            row.style.color = '#ffe27a';
        }
    }

    /** @private */
    _clearHighlight() {
        if (typeof document === 'undefined') return;
        for (const row of document.querySelectorAll(`.${CURRENT_CLASS}`)) {
            row.classList.remove(CURRENT_CLASS);
            row.style.color = '';
        }
    }

    /**
     * Stop listening and take the strip off the page.
     *
     * The walk is shared by Crafting Plan, the task board's merged walk and the Iron Cow queue walk, but only
     * Crafting Plan's setting reaches this. A walk another surface started is not Crafting Plan's to end: it keeps
     * running (and listening) until it finishes, and the teardown then completes.
     * @param {string} [owner] - Who is disabling; with a walk running that this owner did not start, nothing is torn down
     */
    disable(owner = null) {
        if (owner && this.active && this.starter && this.starter !== owner) {
            this._disablePending = true;
            return;
        }
        this.stop('');
        this._teardown();
    }

    /** Drop the listeners; the walk itself is already ended or deliberately left alone. @private */
    _teardown() {
        this._disablePending = false;
        for (const unregister of this.unregisterHandlers) {
            try {
                unregister();
            } catch (error) {
                console.error('[CraftingPlanWalk] Cleanup failed:', error);
            }
        }
        this.unregisterHandlers = [];
        this.isInitialized = false;
    }
}

const craftingPlanWalk = new CraftingPlanWalk();

export default craftingPlanWalk;
