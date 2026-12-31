/**
 * Goal Planner panel
 *
 * A list of what you are working towards, and the ordered steps to get there.
 *
 * The panel deliberately does no arithmetic. It collects a goal, hands it to
 * `goal-planner.js` with a context built from the live calculators, and draws
 * what comes back — so anything a number here disagrees with the rest of
 * Toolasha about is a bug in one calculator rather than a second opinion grown
 * inside a panel.
 *
 * ## Refresh is a button, not a timer
 *
 * Ranking every activity the character can do means running the profit
 * calculators a few hundred times. That is not something to do every five
 * seconds behind somebody's back, and it is not something whose answer changes
 * minute to minute. So the plan is computed on demand, the market age it was
 * priced at is printed next to the totals, and the last result is kept so the
 * panel has something to show the moment it opens.
 *
 * *Planning* is not that expensive, though, and the two are now separate.
 * Adding or removing a goal replans every goal immediately against the context
 * already priced — which it has to, because the goals share one bagful of
 * inputs and a removed goal's claims belong to the goals below it. Refresh
 * remains the only thing that goes back to the market.
 *
 * ## Steps that are already done stay on screen
 *
 * A plan re-costed after you bought the base item shows that step struck
 * through rather than one step shorter. Watching steps grey out is the progress
 * bar; a list that silently gets smaller is just a list you no longer trust.
 *
 * ## A step that says "buy 40 materials" can go and buy them
 *
 * Toolasha already knows how to send a shopping list to the marketplace: the
 * missing-materials button does it for an action, `utils/shopping-list.js` does
 * it for a restock, and both are the same three pieces —
 * `createMaterialTab`, `createAutofillManager`, `navigateToMarketplace`. A step
 * that names a purchase gets a button onto whichever of those already fits, so
 * the planner adds an entry point rather than a fourth implementation of
 * marketplace tabs.
 *
 * The list lives in `utils/` rather than beside the consumables panel because
 * this panel is in a different bundle from that one, and a copy each meant two
 * modules with their own tab state fighting over the one marketplace tab bar.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { openMissingMaterials } from '../actions/missing-materials-button.js';
import { openShoppingList } from '../../utils/shopping-list.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { navigateToAction } from '../../utils/item-navigation.js';
import { openCombatZoneAtTier } from '../../utils/combat-zone-open.js';
import { formatKMB, parseKMB, timeReadable } from '../../utils/formatters.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeDraggable, makeResizable, panelHeightCap } from '../../utils/floating-panel.js';
import { restoreGeometry, saveGeometry, saveOpenState, reopenIfLeftOpen } from '../../utils/panel-geometry.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import {
    ledgerViewFor,
    describeGoal,
    describeLeg,
    GOAL_TYPES,
    reservationClaims,
    RESERVATION_OWNER_PREFIX,
    normalizeGoal,
} from './goal-planner.js';
import { shortDuration } from '../../utils/overlay-format.js';
import { buildPlannerContext, planWithVolumes, coinsHeld, goalNames } from './goal-planner-context.js';
import { prepareRouteInput, routeCacheKey, runRouteSearch, ROUTE_OBJECTIVES } from './leveling-route.js';
import { createRoadmapView } from '../roadmap/roadmap-ui.js';
import {
    loadGoalsChecked,
    tryAddGoal,
    MAX_GOALS,
    tryRemoveGoal,
    loadSnapshot,
    saveSnapshot,
    saveCombatGear,
} from './goal-planner-store.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { releaseMissing, reserveMany, reservationsEnabled, release } from '../../utils/inventory-reservations.js';
import { GAME_COLORS, GAME_FRAME, setButtonVariant, styleGameButton } from '../../utils/game-look.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL, maxLevel } from '../../utils/game-maximums.js';

const PANEL_ID = 'toolasha-goal-planner-panel';
const GEOMETRY_KEY = 'goalPlannerPanel';
const DEFAULT_PANEL = { width: 560, height: 620 };
/** Finished route searches kept for an identical second press */
const ROUTE_CACHE_SIZE = 8;
/** How many times in a row the planner prices again on its own after the history pool's cool-down ends */
const MAX_VOLUME_RETRIES = 2;
/** Added to the cool-down's end before the retry, so the pool is not asked at the very moment it lifts */
const VOLUME_RETRY_MARGIN_MS = 1500;

/**
 * Let the browser paint and take input between slices of a route search.
 * @returns {Promise<void>} Resolves on the next macrotask
 */
function yieldToBrowser() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/** The height a compact game button has, kept as its minimum so a long label can grow it */
const COMPACT_BUTTON_HEIGHT = 'calc(var(--button-height-normal, 1.875rem) - 0.375rem)';

const COLORS = {
    border: GAME_COLORS.border,
    hairline: 'rgba(255, 255, 255, 0.10)',
    card: 'rgba(255, 255, 255, 0.04)',
    text: GAME_COLORS.text,
    textDim: GAME_COLORS.textDim,
    // Marks data (a progress fill), never the frame
    accent: '#7fb0ff',
    good: '#7fd6a3',
    bad: '#f0776c',
    warn: '#ffb020',
};

/** Which step kind gets which mark, so a plan can be skimmed down its left edge */
const KIND_GLYPH = {
    earn: '⛏',
    acquire: '🛒',
    enhance: '✦',
    train: '📘',
    build: '🏠',
};

/**
 * Hours, said the way a plan says them.
 * @param {number|null} hours - Hours, or null when unknown
 * @returns {string} e.g. "3h 20m 00s", or "—"
 */
function duration(hours) {
    if (hours === null || !Number.isFinite(hours)) return '—';
    if (hours <= 0) return '0s';
    return timeReadable(Math.round(hours * 3600));
}

/**
 * Coins, signed the way a step means them.
 * @param {number} value - Coins; negative spends
 * @returns {string} e.g. "-12.5M"
 */
function signedCoins(value) {
    const rounded = Math.round(Number(value) || 0);
    if (rounded === 0) return '0';
    return `${rounded > 0 ? '+' : '-'}${formatKMB(Math.abs(rounded))}`;
}

/**
 * @param {string} text - Cell contents
 * @param {Object} [style] - Extra styles
 * @returns {HTMLElement} A span
 */
function span(text, style = {}) {
    const element = document.createElement('span');
    element.textContent = text;
    Object.assign(element.style, style);
    return element;
}

/**
 * A small control that looks like the rest of the panel.
 * @param {string} label - Button text
 * @param {Function} onClick - Click handler
 * @param {Object} [style] - Extra styles
 * @returns {HTMLElement} A button
 */
function button(label, onClick, style = {}) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    // A caller asking for no fill is asking for a bare glyph, which only shows a fill on hover
    styleGameButton(element, style.background === 'none' ? 'icon' : 'quiet', true);
    // A long label wraps and the button grows, rather than spilling out of a fixed height
    Object.assign(element.style, { height: 'auto', minHeight: COMPACT_BUTTON_HEIGHT }, style);
    element.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick(event);
    });
    return element;
}

/**
 * @param {Object} [attributes] - `value`, `placeholder`, `type`, `list`, `width`
 * @returns {HTMLInputElement} An input
 */
function input(attributes = {}) {
    const element = document.createElement('input');
    element.type = attributes.type || 'text';
    if (attributes.placeholder) element.placeholder = attributes.placeholder;
    if (attributes.value !== undefined) element.value = attributes.value;
    if (attributes.list) element.setAttribute('list', attributes.list);
    if (attributes.min !== undefined) element.min = String(attributes.min);
    if (attributes.max !== undefined) element.max = String(attributes.max);
    Object.assign(element.style, {
        background: 'rgba(0, 0, 0, 0.35)',
        border: `1px solid ${COLORS.hairline}`,
        borderRadius: '3px',
        color: COLORS.text,
        fontSize: '11px',
        padding: '2px 6px',
        width: attributes.width || '110px',
    });
    return element;
}

/** What an enhancement bill is, said where somebody is about to spend money on it */
const EXPECTED_MATERIALS_NOTE = 'expected materials — enhancing is random';

/**
 * Whether the character already has what a goal asks for. A goal that cannot be told reads as not reached.
 * @param {Object} goal - A stored goal
 * @returns {boolean} Whether it is reached
 */
function goalReached(goal) {
    const target = Number(goal?.targetLevel);
    if (goal?.type === 'house') return target > 0 && Number(dataManager.getHouseRoomLevel?.(goal.roomHrid)) >= target;
    if (goal?.type === 'skill') {
        const skill = dataManager.getSkills?.()?.find((entry) => entry.skillHrid === goal.skillHrid);
        return target > 0 && Number(skill?.level) >= target;
    }
    if (goal?.type !== 'equipment') return false;
    return Boolean(
        dataManager
            .getInventory?.()
            ?.some(
                (row) =>
                    row.itemHrid === goal.itemHrid &&
                    row.count > 0 &&
                    row.itemLocationHrid !== '/item_locations/market_listing' &&
                    (row.enhancementLevel || 0) >= (Number(goal.enhancementLevel) || 0)
            )
    );
}

/**
 * The ledger entries for a set of plans.
 * @param {Array<Object>} plans - Plans, in goal order
 * @returns {Array<Object>} For `reserveMany`
 */
function claimEntries(plans) {
    return reservationClaims(plans).map(({ plan, lines }) => ({
        ownerId: `${RESERVATION_OWNER_PREFIX}${plan.goalId}`,
        lines,
        label: `Goal: ${plan.title}`,
        // Kept on the claim, so the enhancing panel knows it with the planner off or not loaded
        enhances: plan.steps?.find((step) => step.kind === 'enhance' && !step.done)?.details?.itemHrid,
    }));
}

/**
 * What a step would have you buy, and which existing machinery buys it.
 *
 * Four shapes, and each one already has a home:
 *
 * - a craft — the action's inputs, which is exactly what the missing-materials
 *   button computes and puts on the marketplace, so it is handed the action;
 * - a list of house materials — a shopping list, which is what the consumables
 *   restock built its tabs for;
 * - one item off the market — the degenerate shopping list of one, so it goes
 *   the same way and arrives with the quantity already filled in;
 * - an enhancement run — the same list again, from the path optimiser's own
 *   bill. It is the only one of the four whose counts are an *expectation*
 *   rather than a requirement, so it says so on the button and again on the tab
 *   bar it opens: the chain that produced 41.3 attempts will not produce 41.3.
 *
 * @param {Object} step - A plan step
 * @returns {{label: string, title: string, open: Function}|null} The button to draw, if any
 */
export function shoppingFor(step) {
    // Every button here opens the marketplace
    if (!step || step.done || cannotBuy()) return null;
    const details = step.details || {};

    if (step.kind === 'enhance') {
        const wanted = (details.shoppingList || []).filter((item) => item?.itemHrid && item.count > 0);
        if (!wanted.length) return null;
        return {
            label: 'Buy',
            title:
                `Open the marketplace with tabs for the ${wanted.length} thing` +
                `${wanted.length === 1 ? '' : 's'} this run expects to consume. ` +
                'Enhancing is random, so these counts are the average of a distribution, not a bill.',
            open: () => openShoppingList(wanted, { heading: `Enhancing: ${EXPECTED_MATERIALS_NOTE}` }),
        };
    }

    if (step.kind !== 'acquire') return null;

    const materials = (details.materials || [])
        .filter((material) => material?.itemHrid && material.missing > 0)
        .map((material) => ({
            itemHrid: material.itemHrid,
            name: material.name || material.itemHrid.split('/').pop(),
            count: Math.ceil(material.missing),
        }));
    if (materials.length) {
        return {
            label: 'Buy',
            title: `Open the marketplace with tabs for all ${materials.length} missing materials.`,
            open: () => openShoppingList(materials),
        };
    }

    if (details.strategy === 'craft' && details.actionHrid) {
        const actions = Math.max(1, Math.ceil(Number(details.actionsNeeded) || 1));
        return {
            label: 'Buy mats',
            title: 'Open the marketplace on what this craft is short of.',
            open: () => openMissingMaterials(details.actionHrid, actions),
        };
    }

    if (details.itemHrid && details.strategy !== 'craft') {
        const name = details.itemName || details.itemHrid.split('/').pop();
        return {
            label: 'Buy',
            title: 'Open the marketplace on this item, with the quantity filled in.',
            open: () => openShoppingList([{ itemHrid: details.itemHrid, name, count: 1 }]),
        };
    }

    return null;
}

/** The one action enhancing has, and therefore the way to the enhancing screen */
const ENHANCING_ACTION_HRID = '/actions/enhancing/enhance';

/**
 * Where in the game a step would have you go, if anywhere.
 *
 * Every step that names an activity already carries the action hrid it was
 * costed from — the training rate, the earning rate, the craft — so this is a
 * lookup rather than a search, and it goes through
 * {@link navigateToAction}, the same `handleGoToAction` the alt-click
 * navigation and the pinned-actions page use. Nothing new is built for it.
 *
 * A step with nowhere to go simply has nowhere to go: upgrading a house room
 * happens on a screen the game does not navigate to by action hrid, and buying
 * a base item already has a Buy button that opens the marketplace on it.
 *
 * An earning step's rate can name a combat zone — `combat-rates.js` ranks the
 * last all-zones sim alongside every other income — and `navigateToAction`
 * cannot land there directly (see its own doc-comment). The destination
 * carries `combat` and the zone's `difficultyTier` so `_goTo` can send it
 * through `openCombatZoneAtTier` instead.
 *
 * @param {Object} step - A plan step
 * @returns {{actionHrid: string, title: string, combat: boolean, difficultyTier: number}|null}
 *   The destination, if there is one
 */
export function navigationFor(step) {
    if (!step || step.done) return null;
    const details = step.details || {};

    if (step.kind === 'enhance') {
        return { actionHrid: ENHANCING_ACTION_HRID, title: 'Open the enhancing screen.', combat: false };
    }

    // Training and earning both rank actions and keep the winner; an earning
    // step that ran out of its best method mid-plan keeps the legs instead, and
    // the first leg is the one you would start with
    const rate = details.rate?.actionHrid ? details.rate : details.legs?.find((leg) => leg?.rate?.actionHrid)?.rate;
    const actionHrid =
        rate?.actionHrid ||
        (step.kind === 'acquire'
            ? details.strategy === 'craft'
                ? details.actionHrid
                : details.sourceActionHrid
            : null);

    if (!actionHrid) return null;
    const combat = rate?.kind === 'combat';
    return {
        actionHrid,
        title: 'Open this action in the game.',
        combat,
        difficultyTier: combat ? (rate.difficultyTier ?? 0) : 0,
    };
}

/**
 * @param {Array<{value: string, label: string}>} options - What can be chosen
 * @returns {HTMLSelectElement} A select
 */
function select(options) {
    const element = document.createElement('select');
    element.classList.add('toolasha-select');
    Object.assign(element.style, {
        background: 'rgba(0, 0, 0, 0.35)',
        border: `1px solid ${COLORS.hairline}`,
        borderRadius: '3px',
        color: COLORS.text,
        fontSize: '11px',
        padding: '2px 4px',
        maxWidth: '200px',
    });
    for (const option of options) {
        const child = document.createElement('option');
        child.value = option.value;
        child.textContent = option.label;
        element.appendChild(child);
    }
    return element;
}

class GoalPlannerPanel {
    constructor() {
        this.panel = null;
        this.bodyEl = null;
        this.statusEl = null;
        /** Which of the two views the panel shows: `goals` or `roadmap` */
        this.view = 'goals';
        /** The roadmap's own view, made the first time it is shown and dropped with the panel */
        this.roadmap = null;
        this.goals = [];
        this.plans = [];
        /**
         * The last priced context, kept so adding or removing a goal can replan
         * without going back to the market. Refresh is what re-prices it.
         */
        this.context = null;
        /** A message the header should keep showing until the next replan clears it */
        this.notice = null;
        /** What the rate providers want said — a missing or stale combat snapshot, say */
        this.rateNotes = [];
        /** Which combat loadout the rates were judged against, and the alternatives */
        this.combatStatus = null;
        this.pricedAt = null;
        this.busy = false;
        this.pendingReplan = false;
        this.pendingReprice = false;
        this.formType = null;
        /** Why the last press of Add did nothing (the list is full), shown under the form it was pressed in */
        this.addNotice = null;
        this.loaded = null;
        /** Characters the planner was switched off for, until their claims are made again */
        this.switchedOff = new Set();
        this._unwatch = null;
        /** The goals are being read, so an empty list says nothing yet; the Next Goal Step tile asks too */
        this.reading = false;
        /** The last read of the goals failed, so an empty list is not "none" */
        this.unread = false;
        /**
         * Presses the store has not answered yet (`adding`), and goals removed this session (`removed`): every
         * list read from the store is shown with these applied, so the list follows the press, not the write
         */
        this.adding = new Map();
        this.removed = new Set();
        /** Why the last removal is not on disk, shown until a later one saves */
        this.removeNotice = null;
        /** Character → the newest list write; the next waits for it, so two quick presses never read over each other */
        this.writes = new Map();
        /** Presses so far, so a load they overtook does not put its older list back */
        this.edits = 0;
        this.generation = 0;
        /**
         * Leveling routes by goal id: what the Optimize route button last asked for and what came back.
         * In memory only — a route is an answer to one moment's prices and levels, not something to keep.
         */
        this.routes = new Map();
        /** Finished searches by their full input key, so an identical second press does not search again */
        this.routeCache = new Map();
        /** The timer that prices again once the history pool's cool-down ends, and how many have fired in a row */
        this.volumeRetryTimer = null;
        this.volumeRetries = 0;
    }

    /**
     * Capture the character and feature lifetime for an asynchronous operation.
     * @returns {() => boolean} Whether the result still belongs to this panel
     */
    _currentOperation() {
        const generation = this.generation;
        const owner = dataManager.getCurrentCharacterId() || null;
        return () => this.generation === generation && (dataManager.getCurrentCharacterId() || null) === owner;
    }

    /**
     * Open the panel, or raise it if it is already up.
     * @param {Object} [options] - `remember: false` when reopening at start-up
     */
    show({ remember = true } = {}) {
        if (remember) saveOpenState(GEOMETRY_KEY, true);
        if (this.panel && document.body.contains(this.panel)) {
            bringPanelToFront(this.panel);
            return;
        }
        this._create();
        // Closing cancelled the pending re-pricing; the pricing it was for is still owed
        this._scheduleVolumeRetry();
    }

    /**
     * Put the panel away.
     * @param {Object} [options] - `remember: false` to close without recording it
     */
    hide({ remember = true } = {}) {
        if (remember) saveOpenState(GEOMETRY_KEY, false);
        // A search nobody can see is work for nothing: closing stops it, and reopening says so
        for (const state of this.routes.values()) this._stopRouteState(state);
        this._clearVolumeRetry();
        this._remove();
    }

    toggle() {
        if (this.panel) this.hide();
        else this.show();
    }

    /** Ctrl+K "Roadmap": open the panel on the roadmap, or put it away when that is already on screen */
    toggleRoadmap() {
        if (this.panel && this.view === 'roadmap') {
            this.hide();
            return;
        }
        this.show();
        this._switchView('roadmap');
    }

    /**
     * Show the goals or the roadmap. A running roadmap plan goes on while the goals are looked at.
     * @param {'goals'|'roadmap'} view - Which
     */
    _switchView(view) {
        this.view = view;
        if (!this.panel) return;
        const onRoadmap = view === 'roadmap';
        if (onRoadmap && !this.roadmap) this.roadmap = createRoadmapView(this.roadmapEl);
        this.bodyEl.style.display = onRoadmap ? 'none' : '';
        this.roadmapEl.style.display = onRoadmap ? '' : 'none';
        // Both belong to the goals: the roadmap has its own button and says its own age
        this.statusEl.style.display = onRoadmap ? 'none' : '';
        this.refreshEl.style.display = onRoadmap ? 'none' : '';
        for (const [name, chip] of Object.entries(this.viewChips)) {
            setButtonVariant(chip, name === view ? 'primary' : 'quiet');
        }
    }

    /**
     * Whose reservations are for one house room: its goals', whose claims the House panel must not count
     * against that room.
     * @param {string} roomHrid - House room
     * @returns {Array<string>} Ledger owner ids
     */
    houseClaimOwners(roomHrid) {
        return this.goals
            .filter((goal) => goal.type === 'house' && goal.roomHrid === roomHrid)
            .map((goal) => `${RESERVATION_OWNER_PREFIX}${goal.id}`);
    }

    /** Feature-registry entry point: read the goals back and reopen if left open */
    async initialize() {
        const current = this._currentOperation();
        await this.load();
        if (!current()) return;
        reopenIfLeftOpen(GEOMETRY_KEY, () => {
            if (current()) this.show({ remember: false });
        });

        registerCommand({
            name: 'Goal Planner',
            row: 'goalNextStep',
            hint: 'Ordered steps to a goal, costed',
            run: () => this.toggle(),
        });
        registerCommand({
            name: 'Roadmap',
            row: 'goalNextStep',
            hint: 'What to buy next so net worth grows the most',
            run: () => this.toggleRoadmap(),
        });

        this._watchForReached();

        // The steps' words follow Iron Cow Mode, so switching it prices and draws them again
        this._offMode?.();
        this._offMode = config.onSettingChange?.('ironCow_enabled', () => {
            if (current() && this.goals.length) this.refresh();
        });

        // With no pricing: a goal reached or removed since the planner last replanned lets its claim go here
        const back = this.switchedOff.has(dataManager.getCurrentCharacterId());
        if (!this.unread) {
            this.switchedOff.delete(dataManager.getCurrentCharacterId());
            await this._settleClaims(() => !current(), { evenReleased: back });
        }
    }

    /**
     * Feature-registry teardown — also the character-switch boundary.
     *
     * `this.context` carries the ranked activities, the acquisition and XP-rate
     * caches, and `this.plans` the last drawn steps — all of them read live
     * game state exactly once, at whichever character built them. `load()`
     * replaces `this.plans` only when the next character has a saved snapshot,
     * so without this reset a character who has never opened the planner would
     * inherit the previous one's plans outright, and `replan()` without a
     * refresh would quote a new goal against the previous character's ranked
     * income and cached prices — a different person's crafting skill, gear and
     * coins, presented as this one's.
     */
    disable() {
        // Turned off, not a character switch (which disables with the setting still on): nothing will restate or
        // release the goals' claims while it is off, so they would hide stock until they expired
        this._unwatch?.();
        this._unwatch = null;
        this._offMode?.();
        this._offMode = null;
        if (config.getSetting('goalPlanner') === false) {
            // Turned back on, these claims are made again from the last plans
            this.switchedOff.add(dataManager.getCurrentCharacterId());
            releaseMissing(RESERVATION_OWNER_PREFIX, []).catch((error) =>
                console.error('[GoalPlanner] Releasing reservations failed:', error)
            );
        }
        this.generation += 1;
        unregisterCommand('Goal Planner');
        unregisterCommand('Roadmap');
        this._clearVolumeRetry();
        this.volumeRetries = 0;
        this._remove();
        this.busy = false;
        // A route waiting on a pricing that disable abandoned wakes, sees the switch, and draws nothing
        this._settleIdle();
        this.pendingReplan = false;
        this.pendingReprice = false;
        this.loaded = null;
        this.reading = false;
        this.unread = false;
        this.formType = null;
        this.addNotice = null;
        this.adding.clear();
        this.removed.clear();
        this.removeNotice = null;
        // `writes` stays: an edit already pressed is finished, and the next read or edit waits for it
        this.goals = [];
        this.context = null;
        this.plans = [];
        this.rateNotes = [];
        this.combatStatus = null;
        this.pricedAt = null;
        this.notice = null;
        this.routes = new Map();
        this.routeCache = new Map();
    }

    /**
     * Read the stored goals and the last plans, once per character.
     * @returns {Promise<void>}
     */
    async load() {
        const current = this._currentOperation();
        const edits = this.edits;
        this.reading = true;
        // An edit from before the panel was last turned off may still be on its way to storage
        await this.writes.get(dataManager.getCurrentCharacterId() || null);
        if (!current()) return;
        const { goals, readable } = await loadGoalsChecked();
        if (!current()) return;
        const snapshot = await loadSnapshot();
        if (!current()) return;
        // A press answered during the read has already put a newer list here
        if (edits === this.edits || this.adding.size) this.goals = this._withPresses(goals);
        this.plans = snapshot?.plans || [];
        // When the market was read, not when the plans were last saved: adding a goal replans
        // against the old prices and saves again. Snapshots from before `pricedAt` was stored
        // only have the save time.
        this.pricedAt = snapshot ? (snapshot.pricedAt !== undefined ? snapshot.pricedAt : snapshot.computedAt) : null;
        this.reading = false;
        this.unread = !readable;
        this._render();
    }

    /**
     * Bring the goals' claims into line with the list as read, with no pricing: let go those of goals reached or
     * gone, and put back from the last plans any that are missing (expired, say).
     * @param {() => boolean} gone - Whether the character or the feature has moved on
     * @param {Object} [options]
     * @param {boolean} [options.evenReleased] - The planner is being turned back on: take back the release that
     *   turning it off made. No player can release a goal's claim by hand, so none of theirs is undone
     * @returns {Promise<void>}
     */
    async _settleClaims(gone, { evenReleased = false } = {}) {
        const open = new Set(this.goals.filter((goal) => !goalReached(goal)).map((goal) => goal.id));
        try {
            await releaseMissing(
                RESERVATION_OWNER_PREFIX,
                [...open].map((id) => `${RESERVATION_OWNER_PREFIX}${id}`)
            );
            const plans = this.plans.filter((plan) => open.has(plan.goalId));
            if (!plans.length || !reservationsEnabled() || gone()) return;
            await reserveMany(claimEntries(plans), { abandoned: gone, missingOnly: true, evenReleased });
        } catch (error) {
            console.error('[GoalPlanner] Settling reservations failed:', error);
        }
    }

    /** Let a goal's claim go as soon as the character has what it asks for, not at the next load */
    _watchForReached() {
        this._unwatch?.();
        let held = new Set(this.goals.filter(goalReached).map((goal) => goal.id));
        const check = () => {
            const reached = new Set(this.goals.filter(goalReached).map((goal) => goal.id));
            for (const id of reached) {
                if (held.has(id)) continue;
                release(`${RESERVATION_OWNER_PREFIX}${id}`)?.catch((error) =>
                    console.error('[GoalPlanner] Releasing reservations failed:', error)
                );
            }
            held = reached;
        };
        const events = ['items_updated', 'skills_updated', 'house_rooms_updated'];
        for (const event of events) dataManager.on?.(event, check);
        this._unwatch = () => {
            for (const event of events) dataManager.off?.(event, check);
        };
    }

    /**
     * Re-cost every goal against the market as it stands now.
     *
     * The whole plan is recomputed rather than patched: a step is satisfied or
     * not by the character's present state, and the only way to know which is
     * to ask again. Steps that have become satisfied come back marked done.
     *
     * @returns {Promise<void>}
     */
    async refresh() {
        // A press is a fresh start for the automatic retries below
        this.volumeRetries = 0;
        await this.replan({ reprice: true });
    }

    /** One automatic re-pricing; `replan` reports its own failures on the panel, this only keeps the call from throwing */
    async _priceAgainQuietly() {
        try {
            await this.replan({ reprice: true });
        } catch (error) {
            console.error('[GoalPlanner] Pricing again after the history cool-down failed:', error);
        }
    }

    /** Drop the pending automatic re-pricing, if any */
    _clearVolumeRetry() {
        if (this.volumeRetryTimer !== null) clearTimeout(this.volumeRetryTimer);
        this.volumeRetryTimer = null;
    }

    /**
     * Price again once the market-history pool's cool-down ends, when it is why some volumes were not measured.
     *
     * The step warnings say a volume "could not be checked" and ask for a Refresh; the pool answers again by
     * itself a little later, so waiting for a press is waiting on nothing. At most {@link MAX_VOLUME_RETRIES}
     * in a row, and only while the panel is open for the same character: a pool that keeps refusing is left
     * to the warning and the button.
     */
    _scheduleVolumeRetry() {
        this._clearVolumeRetry();
        const at = this.context?.volumeRetryAt;
        if (!Number.isFinite(at)) {
            this.volumeRetries = 0;
            return;
        }
        if (!this.panel || this.volumeRetries >= MAX_VOLUME_RETRIES) return;
        const current = this._currentOperation();
        this.volumeRetryTimer = setTimeout(
            () => {
                this.volumeRetryTimer = null;
                // Turned off while it waited: the volumes it was for are no longer wanted
                if (!current() || !this.panel || config.getSetting('market_pooledHistory') !== true) return;
                this.volumeRetries += 1;
                this._priceAgainQuietly();
            },
            Math.max(0, at - Date.now()) + VOLUME_RETRY_MARGIN_MS
        );
    }

    /**
     * Plan every goal again, optionally without going back to the market.
     *
     * Two costs, and only one of them is large. Ranking every activity the
     * character can do — `buildPlannerContext` — is a few hundred profit
     * calculations and is what the Refresh button is for. Running the goals
     * through the planner is milliseconds, and it is all that adding or
     * removing a goal needs (plus how fast the market takes what the new goal
     * alone reads, see `planWithVolumes`): the prices have not changed since the
     * last pricing, so re-fetching them to answer "what does this new goal cost"
     * would be spending seconds to learn nothing.
     *
     * So the priced context is kept and reused, with the two things that do
     * move between clicks refreshed cheaply off the game state: coins in hand,
     * and the clock. Every goal is replanned rather than only the new one,
     * because the goals share a bagful of inputs — removing a goal has to give
     * its claims back to the goals below it, and that is the same loop.
     *
     * @param {Object} [options] - Options
     * @param {boolean} [options.reprice=false] - Rebuild the context from the market first
     * @returns {Promise<void>}
     */
    async replan({ reprice = false } = {}) {
        if (this.busy) {
            // A goal can be added while a refresh is writing its old plans or
            // restating reservations. That edit needs one more pass, not a
            // dropped request and a new goal with no priced step.
            this.pendingReplan = true;
            this.pendingReprice ||= reprice;
            return;
        }
        this.busy = true;
        this.idle = new Promise((resolve) => (this.resolveIdle = resolve));
        this.notice = null;
        const token = (this.pricingToken = (this.pricingToken || 0) + 1);
        this.pricingProgress = null;
        this._status(reprice && !cannotBuy() ? 'Pricing…' : 'Planning…');
        // Who this plan is for, fixed before the pricing. `buildPlannerContext()`
        // is the multi-second market fetch the "Pricing…" status exists for, and
        // everything after it — the context, the plans, the snapshot write — was
        // adopted under whoever was logged in when it finished. A switch inside
        // it showed the arriving character the departing character's goals and
        // step costs, stamped as priced just now, and `saveSnapshot`'s
        // `writeScoped` filed them over the arriving character's own snapshot.
        const owner = dataManager.getCurrentCharacterId() || null;
        const current = this._currentOperation();
        const gone = () => !current();
        let pricingFailed = false;
        try {
            const pricedNow = reprice || !this.context;
            // The memoised providers and the ranked rates ride along unchanged on
            // a replan; only what a purchase can be measured against moves
            const context = pricedNow
                ? await buildPlannerContext({ goalsNow: () => this.goals, gone })
                : { ...this.context, gold: coinsHeld(), now: Date.now() };
            if (gone()) return;

            // Asks the market how fast things sell, for what these goals read and nothing else, so a goal added
            // to prices already loaded can wait on a lookup or two of its own
            const planned = await planWithVolumes(() => this.goals, context, {
                gone,
                // Dropped once the character changes or this pass is over; `busy` is false the moment a pass
                // finishes, and a newer one sets its own token
                onProgress: (progress) => {
                    if (gone() || !this.busy || this.pricingToken !== token) return;
                    this.pricingProgress = progress;
                    this._status(this._busyStatus(reprice && !cannotBuy() ? 'Pricing…' : 'Planning…'));
                },
            });
            if (!planned || gone()) return;
            // Taken up together, once the lookups are over: until then the plans on screen are the old prices'
            this.context = context;
            if (pricedNow) {
                // The market snapshot's own time: a cached snapshot is not "priced just now".
                // Falls back to now only when no market data loaded (no timestamp exists).
                this.pricedAt = Number.isFinite(context?.pricedAt) ? context.pricedAt : Date.now();
            }
            this.plans = planned.plans;
            this.rateNotes = this.context.rateNotes || [];
            this.combatStatus = this.context.combatStatus || null;
            // Only a pass that just asked the market says whether the pool still owes volumes: a replan on the old
            // prices that asked nothing must not arm a pricing nobody asked for, and one that found the pool
            // answering again must not drop the pricing already waiting for the volumes it refused before
            if (pricedNow || (planned.asked && Number.isFinite(this.context.volumeRetryAt))) {
                this._scheduleVolumeRetry();
            }
            // Drawn and released without waiting for the write, which sits out storage's debounce
            this._render();
            saveSnapshot(this.plans, owner, this.pricedAt);
            await this._recordReservations(gone);
        } catch (error) {
            if (gone()) return;
            console.error('[GoalPlanner] Planning failed:', error);
            // On `notice` rather than straight to the status line: the redraw in
            // `finally` rewrites that line, so a message put there directly is
            // gone before anybody reads it
            this.notice = reprice ? 'Pricing failed — see the console.' : 'Planning failed — see the console.';
            pricingFailed = reprice;
        } finally {
            if (this.pricingToken === token) this.pricingProgress = null;
            if (current()) {
                this.busy = false;
                this._settleIdle();
                this._render();
                if (this.pendingReplan) {
                    // A queued pass after a failed pricing retries the pricing:
                    // replanning on the old prices would clear the failure notice
                    // while still showing the stale costs it warned about
                    const repriceAgain = this.pendingReprice || pricingFailed;
                    this.pendingReplan = false;
                    this.pendingReprice = false;
                    await this.replan({ reprice: repriceAgain });
                }
            }
        }
    }

    /**
     * Tell the reservation ledger what these goals now claim of the bag.
     *
     * A goal's claim persists — the goal does — so it is re-stated on every
     * replan and dropped when the goal is. The whole goal list is in hand here,
     * which is what makes a deleted goal's claim observable rather than
     * something that has to time out: any `goal:` owner not on this list is a
     * goal the player removed.
     *
     * The ledger is scoped to whoever is logged in at the moment of each write,
     * and every one of these is an await — so the switch is re-checked before
     * each of them rather than once at the top. Half a restatement written into
     * the arriving character's ledger holds their bag back for goals that are
     * not theirs.
     *
     * @param {() => boolean} gone - Whether the character has changed since the replan began
     * @returns {Promise<void>}
     */
    async _recordReservations(gone) {
        if (gone()) return;
        try {
            const live = this.plans.map((plan) => `${RESERVATION_OWNER_PREFIX}${plan.goalId}`);
            // The sweep runs whether or not the ledger is switched on, as the
            // ledger's own release paths do: it can only ever REMOVE a claim, so
            // it cannot make a figure wrong, and a deleted goal's claim left in
            // storage while the setting is off is a phantom that holds stock
            // back from every plan the moment it is switched on again. Only the
            // claims below need the setting, and `reserve()` gates on it itself.
            await releaseMissing(RESERVATION_OWNER_PREFIX, live);
            if (!reservationsEnabled() || gone()) return;
            // One ledger write for every goal: a save per goal took seconds each
            await reserveMany(claimEntries(this.plans), { abandoned: gone });
        } catch (error) {
            console.error('[GoalPlanner] Recording reservations failed:', error);
        }
    }

    /**
     * A list as read from the store, with the presses it may not know about yet.
     * @param {Array<Object>} goals - Goals as the store gave them
     * @returns {Array<Object>} The goals to show
     */
    _withPresses(goals) {
        const list = goals.filter((goal) => !this.removed.has(goal.id));
        for (const goal of this.adding.values()) {
            if (!list.some((entry) => entry.id === goal.id)) list.push(goal);
        }
        return list;
    }

    /**
     * Run a list write after the ones pressed before it. With none running it starts in the calling tick.
     *
     * The edit was shown the moment it was pressed, so turning the planner off does not cancel it.
     * @param {() => Promise<*>} task - The store call
     * @returns {Promise<*>} Its answer, or null when the character changed while it waited
     */
    async _inOrder(task) {
        const owner = dataManager.getCurrentCharacterId() || null;
        const previous = this.writes.get(owner);
        let done;
        const own = new Promise((resolve) => (done = resolve));
        this.writes.set(owner, own);
        try {
            if (previous) await previous;
            return (dataManager.getCurrentCharacterId() || null) === owner ? await task() : null;
        } finally {
            if (this.writes.get(owner) === own) this.writes.delete(owner);
            done();
        }
    }

    /**
     * Add a goal: on the list at once, then saved and planned against the prices already loaded.
     * @param {Object} raw - A goal from the creation form
     * @returns {Promise<void>}
     */
    async addGoal(raw) {
        const current = this._currentOperation();
        const goal = normalizeGoal(raw);
        const key = (entry) => JSON.stringify({ ...entry, id: null, createdAt: null });
        // Shown ahead of the store only where the store is expected to take it
        const early = goal && this.goals.length < MAX_GOALS && !this.goals.some((entry) => key(entry) === key(goal));
        this.edits += 1;
        if (early) {
            this.adding.set(goal.id, goal);
            this.goals = [...this.goals, goal];
            this.addNotice = null;
            // The form stays as typed until the store answers, so a refusal loses nothing
            this._render();
        }
        const previous = this.goals.filter((entry) => entry.id !== goal?.id);
        const answer = await this._inOrder(() => tryAddGoal(goal || raw));
        if (!answer || !current()) return;
        const { goals, outcome } = answer;
        this.adding.delete(goal?.id);
        this.goals = this._withPresses(goals);
        if (outcome === 'full') {
            // Say so under the form that was pressed, and leave the form open (closing it would read as the
            // goal having been taken)
            // The real count, not the limit: a sync can leave a list past it. And no promise that a removal
            // lasts: the list keeps no tombstones, so with sync on a removed goal can return from another
            // device's copy
            this.addNotice =
                `The goal list is full (${goals.length} goals, limit ${MAX_GOALS}). Remove one to make room. ` +
                'With sync on, a goal you remove can come back from another device.';
            this._render();
            // Nothing was added, but the read may have brought in another tab's or a pull's goals. Plans share
            // coins and materials in goal order, so those change what the cards should say.
            if (early || JSON.stringify(previous) !== JSON.stringify(goals)) await this.replan();
            return;
        }
        if (outcome === 'unsaved') {
            // On the list for now (so it is planned and shown) but not on disk: say so under the form and
            // leave the form open, rather than closing it as if the goal had been kept
            this.addNotice =
                'The goal was added but could not be saved, so it may be lost if you close or reload the game. ' +
                'Changing the goal list again tries to save it once more.';
            this._render();
            await this.replan();
            return;
        }
        this.addNotice = null;
        this.formType = null;
        // A save writes the whole list, so it carries an earlier removal that failed
        if (outcome === 'added') {
            this.removeNotice = null;
            this.unread = false;
        }
        this._render();
        await this.replan();
    }

    /**
     * Drop a goal, and give what it had claimed back to the goals below it.
     *
     * The card goes at once. Filtering the dead plan out is not enough now that the plans share a
     * ledger: a goal that was planning around a stack the removed goal had taken
     * is still planning around it until the allocation is run again.
     *
     * @param {string} goalId - The goal's id
     * @returns {Promise<void>}
     */
    async removeGoal(goalId) {
        // Fixed before the store round trip, same as `replan()`: a character
        // switch during that read must not have the write below land under
        // whoever is current when it finishes rather than whoever removed the
        // goal — `saveSnapshot` writes to `characterKey()` resolved at call
        // time, so an unpinned call is a silent handoff of one character's
        // plans to another's snapshot.
        const owner = dataManager.getCurrentCharacterId() || null;
        const current = this._currentOperation();
        this.edits += 1;
        this.removed.add(goalId);
        this.adding.delete(goalId);
        const before = this.plans;
        this.goals = this.goals.filter((goal) => goal.id !== goalId);
        this.plans = this.plans.filter((plan) => plan.goalId !== goalId);
        // Dropping the state is what stops a running search: it checks it is still the goal's own
        this.routes.delete(goalId);
        // A place has opened up, so "the list is full" no longer holds
        this.addNotice = null;
        this._render();

        const answer = await this._inOrder(() => tryRemoveGoal(goalId));
        if (!answer || !current()) return;
        this.goals = this._withPresses(answer.goals);
        this.removeNotice = answer.saved
            ? null
            : 'The goal was removed but that could not be saved, so it may come back if you close or reload ' +
              'the game. Changing the goal list again tries to save it once more.';

        if (!this.context && !this.busy) {
            // Nothing has been priced this session, so there is nothing to
            // reallocate against; saying so beats a silent full market fetch
            this._render();
            this._status('Removed — press Refresh to price the rest.');
            saveSnapshot(this.plans, owner, this.pricedAt);
            // No replan follows to let the removed goal's claim go
            await this._handOverClaim(before, () => !current());
            return;
        }

        this._render();
        // While a first pricing runs this only queues the pass that follows it
        await this.replan();
    }

    /**
     * Without a replan: release what is no longer an open goal's, and claim for the one goal that takes over a
     * claim the removed goal was standing for. No other goal is claimed again from these old plans.
     * @param {Array<Object>} before - The plans with the removed goal's still among them
     * @param {() => boolean} gone - Whether the character or the feature has moved on
     * @returns {Promise<void>}
     */
    async _handOverClaim(before, gone) {
        const open = new Set(this.goals.filter((goal) => !goalReached(goal)).map((goal) => goal.id));
        try {
            await releaseMissing(
                RESERVATION_OWNER_PREFIX,
                [...open].map((id) => `${RESERVATION_OWNER_PREFIX}${id}`)
            );
            if (!reservationsEnabled() || gone()) return;
            const stoodBehind = new Set(
                claimEntries(before)
                    .filter((entry) => !entry.lines.length)
                    .map((entry) => entry.ownerId)
            );
            const heirs = claimEntries(this.plans.filter((plan) => open.has(plan.goalId))).filter(
                (entry) => entry.lines.length && stoodBehind.has(entry.ownerId)
            );
            // Released when it was claiming nothing, so that mark is no reason to leave it out
            if (heirs.length) await reserveMany(heirs, { abandoned: gone, missingOnly: true, evenReleased: true });
        } catch (error) {
            console.error('[GoalPlanner] Handing a claim over failed:', error);
        }
    }

    // -------------------------------------------------------------------------
    // Panel construction
    // -------------------------------------------------------------------------

    _create() {
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        Object.assign(this.panel.style, {
            position: 'fixed',
            top: '120px',
            left: '90px',
            zIndex: String(config.Z_FLOATING_PANEL),
            width: `min(${DEFAULT_PANEL.width}px, 94vw)`,
            height: panelHeightCap(DEFAULT_PANEL.height, 0.82),
            ...GAME_FRAME,
            color: COLORS.text,
            fontSize: '12px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        const header = this._header();
        this.panel.appendChild(header);

        const contentEl = document.createElement('div');
        Object.assign(contentEl.style, {
            flex: '1',
            overflow: 'auto',
            padding: '8px 10px 12px',
            fontVariantNumeric: 'tabular-nums',
        });
        this.bodyEl = document.createElement('div');
        this.roadmapEl = document.createElement('div');
        this.roadmapEl.dataset.roadmap = '1';
        contentEl.append(this._viewSwitch(), this.bodyEl, this.roadmapEl);
        this.panel.appendChild(contentEl);

        this.detachDrag = makeDraggable(this.panel, header, (position) => {
            saveGeometry(GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        this.detachResize = makeResizable(this.panel, {
            minWidth: 400,
            minHeight: 240,
            onResize: (size) => saveGeometry(GEOMETRY_KEY, size),
        });

        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);
        restoreGeometry(this.panel, GEOMETRY_KEY, { width: 400, height: 240 });

        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header,
            body: contentEl,
            panelKey: GEOMETRY_KEY,
            beforeEl: header.lastElementChild,
            accent: COLORS.text,
        });

        // A panel opened before the goals came back from storage would show an empty list and look like it had
        // lost them. Asked for before the draw, which then says they are being read
        if (!this.loaded) this.loaded = this.load();
        this._render();
        this._switchView(this.view);
    }

    /** The Goals / Roadmap switch above either view */
    _viewSwitch() {
        const strip = document.createElement('div');
        Object.assign(strip.style, { display: 'flex', gap: '6px', marginBottom: '8px' });
        this.viewChips = {};
        for (const [name, label] of Object.entries({ goals: 'Goals', roadmap: 'Roadmap' })) {
            const chip = button(label, () => this._switchView(name));
            chip.dataset.view = name;
            if (hasCoarsePointer()) chip.style.minHeight = '32px';
            this.viewChips[name] = chip;
            strip.appendChild(chip);
        }
        return strip;
    }

    _header() {
        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            cursor: 'move',
            padding: '7px 8px 7px 11px',
            borderBottom: `1px solid ${COLORS.border}`,
            userSelect: 'none',
            flex: '0 0 auto',
        });

        // One line at any width: the status is what gives way, with its full text in its title
        const title = span('Goal Planner', {
            fontWeight: 'bold',
            color: COLORS.text,
            whiteSpace: 'nowrap',
            flexShrink: '0',
        });

        this.statusEl = span('', {
            color: COLORS.textDim,
            fontSize: '11px',
            minWidth: '0',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
        });

        const spacer = document.createElement('div');
        spacer.style.flex = '1';

        const refresh = button('Refresh', () => this.refresh());
        refresh.title = 'Re-price every plan against the market data loaded now.';
        if (hasCoarsePointer()) refresh.style.minHeight = '28px';
        refresh.style.flexShrink = '0';
        refresh.style.whiteSpace = 'nowrap';
        this.refreshEl = refresh;

        const close = button('✕', () => this.hide(), {
            background: 'none',
            border: 'none',
            color: COLORS.text,
            fontSize: '13px',
            padding: '2px 4px',
        });

        header.append(title, this.statusEl, spacer, refresh, close);
        return header;
    }

    /**
     * @param {string} text - What the header's status line says
     */
    _status(text) {
        if (!this.statusEl) return;
        this.statusEl.textContent = text;
        this.statusEl.title = text;
    }

    /**
     * What the status line says while a pricing pass runs: the plain word, or how many market
     * volumes have been looked up of how many there are to look up.
     * @param {string} plain - The line without a count
     * @returns {string}
     */
    _busyStatus(plain) {
        const progress = this.pricingProgress;
        const verb = cannotBuy() ? 'Planning' : 'Pricing';
        return progress && progress.total > 0 ? `${verb} ${progress.done} of ${progress.total}…` : plain;
    }

    // -------------------------------------------------------------------------
    // Rendering
    // -------------------------------------------------------------------------

    _render() {
        if (!this.bodyEl) return;
        // While an add is unanswered or its refusal stands, the player still has their goal in the form, and any redraw
        // (the replan after it, a queued one) would rebuild those inputs empty
        const fields = () => [...this.bodyEl.querySelectorAll('[data-goal-add] input, [data-goal-add] select')];
        const typed = this.addNotice || this.adding.size ? fields().map((field) => field.value) : null;
        this._draw();
        if (typed) {
            const after = fields();
            if (after.length === typed.length) after.forEach((field, index) => (field.value = typed[index]));
        }
    }

    /**
     * Draw the panel from the current state.
     * @returns {void}
     */
    _draw() {
        this.bodyEl.replaceChildren();

        if (this.refreshEl) {
            this.refreshEl.title = cannotBuy()
                ? 'Plan every goal again from your levels and what you hold now.'
                : 'Re-price every plan against the market data loaded now.';
        }

        // With nothing bought there is no price time to show
        const priced = this.pricedAt
            ? `priced ${new Date(this.pricedAt).toLocaleTimeString()}${pricedAgo(this.pricedAt)}`
            : 'not priced yet';
        const idle = cannotBuy() ? (this.pricedAt ? '' : 'not planned yet') : priced;
        this._status(this.notice || (this.busy ? this._busyStatus(cannotBuy() ? 'Planning…' : 'Pricing…') : idle));

        this.bodyEl.appendChild(this._addSection());
        if (this.removeNotice) {
            this.bodyEl.appendChild(span(this.removeNotice, { display: 'block', color: COLORS.bad }));
        }

        // A rate that is missing or old is worth a line: a plan that ranks
        // gathering first because nobody has ever run an all-zones sim looks
        // exactly like a plan that ranks gathering first because it wins.
        const rateNotes = (this.rateNotes || []).filter((note) => !cannotBuy() || !/market|price/i.test(note));
        for (const note of rateNotes) {
            this.bodyEl.appendChild(
                span(note, {
                    display: 'block',
                    color: COLORS.textDim,
                    fontSize: '11px',
                    marginTop: '6px',
                })
            );
        }

        try {
            const picker = this._loadoutPicker();
            if (picker) this.bodyEl.appendChild(picker);
        } catch (error) {
            console.error('[GoalPlanner] Drawing the loadout picker failed:', error);
        }

        if (!this.goals.length) {
            this.bodyEl.appendChild(
                span(
                    this.reading
                        ? 'Reading your goals…'
                        : this.unread
                          ? 'Your goals could not be read. They are not lost; reload the page to try again.'
                          : 'No goals yet. Add one above and the planner will work out the order and the bill.',
                    {
                        display: 'block',
                        color: COLORS.textDim,
                        marginTop: '10px',
                    }
                )
            );
            return;
        }

        const byGoal = new Map(this.plans.map((plan) => [plan.goalId, plan]));
        for (const goal of this.goals) {
            try {
                this.bodyEl.appendChild(this._goalCard(goal, byGoal.get(goal.id) || null));
            } catch (error) {
                console.error('[GoalPlanner] Drawing a goal failed:', error);
                this.bodyEl.appendChild(
                    span(`${describeGoal(goal, goalNames)} could not be drawn.`, {
                        display: 'block',
                        color: COLORS.bad,
                    })
                );
            }
        }

        // One fetch priced every card, so the sentence about that fetch belongs
        // to the panel rather than to each of them
        const note = cannotBuy()
            ? ''
            : withoutSavedAge(this.plans.find((plan) => plan?.confidence?.note)?.confidence?.note);
        if (note) {
            this.bodyEl.appendChild(
                span(note, {
                    display: 'block',
                    color: COLORS.textDim,
                    fontSize: '11px',
                    borderTop: `1px solid ${COLORS.hairline}`,
                    paddingTop: '5px',
                    marginTop: '2px',
                })
            );
        }
    }

    /**
     * Which loadout the combat rates are judged against.
     *
     * Only drawn when the answer is a genuine choice. One combat loadout, or
     * none, is not a decision worth a control — the resolution order in
     * `combat-rates.js` settles it and saying so in a note is enough. Two or
     * more and the planner is guessing, so the guess is offered for correction
     * and the correction is remembered.
     *
     * @returns {HTMLElement|null} The picker, or null when there is nothing to pick
     */
    _loadoutPicker() {
        const status = this.combatStatus;
        const choices = status?.loadoutChoices || [];
        if (choices.length < 2) return null;

        const strip = document.createElement('div');
        Object.assign(strip.style, {
            display: 'flex',
            gap: '6px',
            alignItems: 'center',
            marginTop: '4px',
            fontSize: '11px',
            color: COLORS.textDim,
        });
        strip.appendChild(span('Combat rates judged against:'));

        const picker = select(choices.map((name) => ({ value: name, label: name })));
        picker.value = status.loadoutName || choices[0];
        picker.title =
            'Which loadout counts as your combat gear. The "gear changed" warning means this loadout no ' +
            'longer matches the one the saved run was measured in.';
        picker.addEventListener('change', async () => {
            await saveCombatGear({ preferred: picker.value });
            await this.refresh();
        });
        strip.appendChild(picker);

        return strip;
    }

    /**
     * The add-a-goal strip, and the form for whichever type is being added.
     * @returns {HTMLElement} The section
     */
    _addSection() {
        const section = document.createElement('div');
        section.style.marginBottom = '10px';
        section.dataset.goalAdd = '1';

        const strip = document.createElement('div');
        Object.assign(strip.style, { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' });
        strip.appendChild(span('Add goal:', { color: COLORS.textDim }));

        for (const [type, label] of Object.entries(GOAL_TYPES)) {
            const chip = button(label, () => {
                this.formType = this.formType === type ? null : type;
                this.addNotice = null;
                this._render();
            });
            if (this.formType === type) {
                setButtonVariant(chip, 'primary');
            }
            strip.appendChild(chip);
        }
        section.appendChild(strip);

        if (this.formType) {
            try {
                section.appendChild(this._form(this.formType));
            } catch (error) {
                console.error('[GoalPlanner] Drawing the goal form failed:', error);
                section.appendChild(span('The form could not be drawn.', { display: 'block', color: COLORS.bad }));
            }
            if (this.addNotice) {
                section.appendChild(span(this.addNotice, { display: 'block', color: COLORS.bad, marginTop: '4px' }));
            }
        }

        return section;
    }

    /**
     * The creation form for one goal type.
     * @param {string} type - A key of GOAL_TYPES
     * @returns {HTMLElement} The form
     */
    _form(type) {
        const form = document.createElement('div');
        Object.assign(form.style, {
            display: 'flex',
            gap: '6px',
            alignItems: 'center',
            flexWrap: 'wrap',
            marginTop: '6px',
            padding: '6px 8px',
            background: COLORS.card,
            borderRadius: '4px',
        });

        const gameData = dataManager.getInitClientData?.() || {};

        if (type === 'gold') {
            const amount = input({ placeholder: '500M', width: '110px' });
            form.append(span('Coins:', { color: COLORS.textDim }), amount);
            form.appendChild(
                button('Add', () => {
                    const value = parseKMB(amount.value) || Number(amount.value);
                    this.addGoal({ type: 'gold', amount: value });
                })
            );
            return form;
        }

        if (type === 'equipment') {
            const items = Object.entries(gameData.itemDetailMap || {})
                .filter(([_hrid, detail]) => detail?.equipmentDetail)
                .map(([hrid, detail]) => ({ hrid, name: detail.name || hrid }))
                .sort((a, b) => a.name.localeCompare(b.name));

            const listId = 'toolasha-planner-items';
            const datalist = document.createElement('datalist');
            datalist.id = listId;
            for (const item of items) {
                const option = document.createElement('option');
                option.value = item.name;
                datalist.appendChild(option);
            }
            form.appendChild(datalist);

            const name = input({ placeholder: 'Sinister Cape', list: listId, width: '160px' });
            const level = input({
                type: 'number',
                value: '10',
                min: 0,
                max: ENHANCEMENT_SOLVER_MAX_LEVEL,
                width: '54px',
            });
            form.append(span('Item:', { color: COLORS.textDim }), name, span('+', { color: COLORS.textDim }), level);
            form.appendChild(
                button('Add', () => {
                    const match = items.find((item) => item.name.toLowerCase() === name.value.trim().toLowerCase());
                    if (!match) {
                        this._status('No item by that name.');
                        return;
                    }
                    this.addGoal({
                        type: 'equipment',
                        itemHrid: match.hrid,
                        enhancementLevel: Number(level.value),
                    });
                })
            );
            return form;
        }

        if (type === 'skill') {
            const skills = (dataManager.getSkills?.() || []).map((skill) => ({
                value: skill.skillHrid,
                label: skill.skillHrid
                    .split('/')
                    .pop()
                    .replace(/^./, (c) => c.toUpperCase()),
            }));
            const picker = select(skills.length ? skills : [{ value: '', label: 'No skills loaded' }]);
            const level = input({ type: 'number', value: '100', min: 1, max: maxLevel(), width: '58px' });
            form.append(
                span('Skill:', { color: COLORS.textDim }),
                picker,
                span('to', { color: COLORS.textDim }),
                level
            );
            form.appendChild(
                button('Add', () => {
                    if (!picker.value) return;
                    this.addGoal({ type: 'skill', skillHrid: picker.value, targetLevel: Number(level.value) });
                })
            );
            return form;
        }

        const rooms = Object.entries(gameData.houseRoomDetailMap || {})
            .map(([hrid, detail]) => ({ value: hrid, label: detail?.name || hrid.split('/').pop() }))
            .sort((a, b) => a.label.localeCompare(b.label));
        const picker = select(rooms.length ? rooms : [{ value: '', label: 'No rooms loaded' }]);
        const level = input({ type: 'number', value: '8', min: 1, max: 8, width: '54px' });
        form.append(span('Room:', { color: COLORS.textDim }), picker, span('to', { color: COLORS.textDim }), level);
        form.appendChild(
            button('Add', () => {
                if (!picker.value) return;
                this.addGoal({ type: 'house', roomHrid: picker.value, targetLevel: Number(level.value) });
            })
        );
        return form;
    }

    /**
     * One goal, with its plan below it.
     * @param {Object} goal - A normalised goal
     * @param {Object|null} plan - Its plan, when one has been computed
     * @returns {HTMLElement} The card
     */
    _goalCard(goal, plan) {
        const card = document.createElement('div');
        Object.assign(card.style, {
            border: `1px solid ${COLORS.hairline}`,
            borderRadius: '5px',
            padding: '7px 9px',
            marginBottom: '9px',
            background: COLORS.card,
        });

        const heading = document.createElement('div');
        Object.assign(heading.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            borderBottom: `1px solid ${COLORS.hairline}`,
            paddingBottom: '4px',
            marginBottom: '5px',
        });

        const title = span(plan?.title || describeGoal(goal, goalNames), { fontWeight: 'bold', color: COLORS.text });
        heading.appendChild(title);

        if (plan) {
            const done = plan.satisfied || plan.totals.stepsDone === plan.totals.stepCount;
            heading.appendChild(
                span(done ? 'done' : `${plan.totals.stepsDone}/${plan.totals.stepCount} steps`, {
                    color: done ? COLORS.good : COLORS.textDim,
                    fontSize: '11px',
                })
            );
        }

        const spacer = document.createElement('div');
        spacer.style.flex = '1';
        heading.appendChild(spacer);
        heading.appendChild(
            button('✕', () => this.removeGoal(goal.id), {
                background: 'none',
                border: 'none',
                color: COLORS.textDim,
                padding: '0 2px',
            })
        );
        card.appendChild(heading);

        if (!plan) {
            const waiting = this.busy || this.adding.has(goal.id);
            const why = waiting ? 'Planning…' : `Not ${cannotBuy() ? 'planned' : 'priced'} yet — press Refresh.`;
            card.appendChild(span(why, { display: 'block', color: COLORS.textDim }));
            return card;
        }

        for (const step of plan.steps) card.appendChild(this._stepRow(step));

        card.appendChild(this._totalsRow(plan));

        for (const warning of plan.confidence.warnings) {
            card.appendChild(span(`⚠ ${warning}`, { display: 'block', color: COLORS.warn, fontSize: '11px' }));
        }

        if (goal.type === 'skill' && !plan.satisfied) {
            try {
                card.appendChild(this._routeSection(goal, plan));
            } catch (error) {
                console.error('[GoalPlanner] Drawing the leveling route failed:', error);
                card.appendChild(
                    span('The leveling route could not be drawn.', { display: 'block', color: COLORS.bad })
                );
            }
        }

        // The pricing note is the same sentence on every card, because every
        // card was priced by the same fetch. Repeated per goal it was four
        // copies of one fact taking up more room than some of the plans; it is
        // drawn once at the foot of the panel instead.
        return card;
    }

    /**
     * One step of a plan, and anything it wants to say underneath.
     *
     * The description wraps rather than being cut off at the column edge. It
     * used to be a nowrap ellipsis with the full text in a `title`, which meant
     * the only way to read a step was to hover a tooltip that then covered the
     * two steps below it — a plan you cannot read without hiding the plan.
     *
     * @param {Object} step - A plan step
     * @returns {HTMLElement} The row, or a wrapper when the step has legs
     */
    _stepRow(step) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0, 1fr) 76px 92px',
            gap: '6px',
            alignItems: 'baseline',
            padding: '1px 0',
            opacity: step.done ? '0.5' : '1',
        });

        row.appendChild(span(KIND_GLYPH[step.kind] || '•', { color: COLORS.textDim }));

        const label = document.createElement('div');
        Object.assign(label.style, {
            minWidth: '0',
            overflowWrap: 'anywhere',
            textDecoration: step.done ? 'line-through' : 'none',
        });

        const description = span(step.description);
        const destination = navigationFor(step);
        if (destination) {
            // A dotted underline rather than a link color: the accent is already
            // the goal title's, and a plan whose every other line is blue stops
            // reading as a plan
            Object.assign(description.style, {
                cursor: 'pointer',
                textDecorationLine: 'underline',
                textDecorationStyle: 'dotted',
                textUnderlineOffset: '2px',
                textDecorationColor: COLORS.textDim,
            });
            description.title = destination.title;
            description.addEventListener('click', () => this._goTo(destination));
        }
        label.appendChild(description);

        const shopping = shoppingFor(step);
        if (shopping) {
            const buy = button(
                shopping.label,
                () => {
                    try {
                        shopping.open();
                    } catch (error) {
                        console.error('[GoalPlanner] Opening the marketplace failed:', error);
                        this._status('The marketplace could not be opened — see the console.');
                    }
                },
                { marginLeft: '6px', padding: '0 6px', verticalAlign: 'baseline' }
            );
            buy.title = shopping.title;
            label.appendChild(buy);
        }

        // The planner has worked out how far along each step already is — 202M
        // of the 903M, Cheesesmithing 105 of 108 — and until now threw it away.
        // A hairline is the cheapest way to say it and does not cost a row.
        const bar = this._progressBar(step);
        if (bar) label.appendChild(bar);
        row.appendChild(label);

        row.appendChild(
            span(step.done ? '' : step.costKnown === false ? '?' : signedCoins(step.goldDelta), {
                textAlign: 'right',
                color:
                    step.costKnown === false
                        ? COLORS.textDim
                        : step.goldDelta > 0
                          ? COLORS.good
                          : step.goldDelta < 0
                            ? COLORS.bad
                            : COLORS.textDim,
            })
        );
        row.appendChild(
            span(step.done ? 'done' : duration(step.timeHours), { textAlign: 'right', color: COLORS.textDim })
        );

        const legs = Array.isArray(step.details?.legs) ? step.details.legs : [];
        const notes = Array.isArray(step.details?.ledgerNotes) ? step.details.ledgerNotes : [];
        if (step.done || (legs.length < 2 && !notes.length)) return row;

        // More than one method means the first one runs out, and *that* is the
        // thing worth seeing — a single sentence would have to bury it
        const wrapper = document.createElement('div');
        wrapper.appendChild(row);
        if (legs.length >= 2) for (const leg of legs) wrapper.appendChild(this._legRow(leg));

        // Why a method that would have won is not on offer. Without this the
        // goal below simply shows a worse rate, which reads as the planner
        // changing its mind rather than as the goal above having spent the stack.
        for (const note of notes) wrapper.appendChild(this._noteRow(note));
        return wrapper;
    }

    /**
     * Take the game to where a step points.
     *
     * The game's navigation is reached through the React root, which is not
     * always there — a failure has to say so on the panel rather than in the
     * console, because from the outside a click that did nothing is
     * indistinguishable from a click that missed.
     *
     * A combat destination cannot be reached by `navigateToAction` alone — it
     * opens the Combat Zones list, not the zone's own panel (see that
     * function's doc-comment) — so those go through `openCombatZoneAtTier`,
     * which also clicks the zone's tile and confirms the panel is the right
     * one at the right tier.
     *
     * @param {{actionHrid: string, combat: boolean, difficultyTier: number}} destination - From {@link navigationFor}
     */
    async _goTo(destination) {
        try {
            if (destination.combat) {
                const result = await openCombatZoneAtTier(destination.actionHrid, destination.difficultyTier);
                if (!result.opened) {
                    this._status('The game would not navigate there.');
                }
                return;
            }

            if (!navigateToAction(destination.actionHrid)) {
                this._status('The game would not navigate there.');
            }
        } catch (error) {
            console.error('[GoalPlanner] Navigating to an action failed:', error);
            this._status('The game would not navigate there — see the console.');
        }
    }

    /**
     * A line under a step explaining what an earlier goal already took.
     * @param {string} note - From the planner's resource ledger
     * @returns {HTMLElement} The row
     */
    _noteRow(note) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0, 1fr)',
            gap: '6px',
            alignItems: 'baseline',
            color: COLORS.textDim,
            fontSize: '11px',
        });

        row.appendChild(span(''));
        const text = document.createElement('div');
        Object.assign(text.style, { minWidth: '0', overflowWrap: 'anywhere', paddingLeft: '10px' });
        text.appendChild(span(`↳ ${note}`));
        row.appendChild(text);
        return row;
    }

    /**
     * How far along a step already is, as a hairline under its description.
     *
     * Only where a fraction means something. A step is either done or not, so a
     * bar at 0% or 100% says nothing the row does not already say and is drawn
     * as nothing at all.
     *
     * @param {Object} step - A plan step
     * @returns {HTMLElement|null} The bar, or null when there is no progress to show
     */
    _progressBar(step) {
        const ratio = Number(step?.progress?.ratio);
        if (step.done || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;

        const track = document.createElement('div');
        Object.assign(track.style, {
            height: '2px',
            marginTop: '2px',
            borderRadius: '1px',
            background: 'rgba(255, 255, 255, 0.08)',
        });

        const fill = document.createElement('div');
        Object.assign(fill.style, {
            height: '100%',
            width: `${Math.round(ratio * 100)}%`,
            borderRadius: '1px',
            background: COLORS.accent,
        });
        track.appendChild(fill);

        const { current, target } = step.progress;
        track.title =
            Number.isFinite(current) && Number.isFinite(target)
                ? `${formatKMB(Math.round(current))} of ${formatKMB(Math.round(target))} — ${Math.round(ratio * 100)}%`
                : `${Math.round(ratio * 100)}%`;
        return track;
    }

    /**
     * One method inside an earning step: what it is, what it raises, how long for.
     * @param {Object} leg - From `planEarnings`
     * @returns {HTMLElement} The row
     */
    _legRow(leg) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0, 1fr) 76px 92px',
            gap: '6px',
            alignItems: 'baseline',
            padding: '0 0 0 0',
            color: COLORS.textDim,
            fontSize: '11px',
        });

        row.appendChild(span(''));
        const text = document.createElement('div');
        Object.assign(text.style, { minWidth: '0', overflowWrap: 'anywhere', paddingLeft: '10px' });
        text.appendChild(span(`↳ ${describeLeg(leg)}`));
        row.appendChild(text);
        row.appendChild(span(signedCoins(leg.gold), { textAlign: 'right' }));
        row.appendChild(span(duration(leg.hours), { textAlign: 'right' }));

        return row;
    }

    /**
     * The bottom line of one plan.
     *
     * The number in the coin column is a *net*, and a bare "-202.0M" under a
     * heading that says "Remaining" reads as a debt rather than as the cost of
     * finishing. So the row says which two figures it is the difference of, and
     * the color follows the sign of the net rather than pretending a plan that
     * costs money is going wrong.
     *
     * @param {Object} plan - A plan
     * @returns {HTMLElement} The row
     */
    _totalsRow(plan) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0, 1fr) 76px 92px',
            gap: '6px',
            alignItems: 'baseline',
            borderTop: `1px solid ${COLORS.hairline}`,
            marginTop: '4px',
            paddingTop: '3px',
            fontWeight: 'bold',
        });

        const {
            goldEarn,
            goldSpend,
            netGold,
            timeKnown,
            timeHours,
            costKnown,
            costFloor,
            fundingBound,
            fundingBoundBecause,
        } = plan.totals;
        const breakdown =
            goldEarn > 0 && goldSpend > 0
                ? ` — earn ${formatKMB(Math.round(goldEarn))}, spend ${formatKMB(Math.round(goldSpend))}`
                : '';

        row.appendChild(span(''));
        const label = span(plan.satisfied ? 'Already there' : `Left to do${breakdown}`, {
            overflowWrap: 'anywhere',
        });
        label.title = plan.satisfied
            ? 'Nothing outstanding on this goal.'
            : 'The steps not yet done: what they earn, what they cost, and the difference. ' +
              'A negative net is what finishing this goal costs you overall, not a debt.';
        row.appendChild(label);

        // A goal's own totals can be exact and still not be the whole story: a
        // goal planned after one with an unpriced cost was planned against free
        // coins that are an upper bound, not a fact (see `fundingBound` in
        // goal-planner.js), so its net is a bound too even though nothing about
        // this goal itself failed to price.
        const bound = costKnown === false || costFloor || fundingBound;
        const net = span(bound ? `≤${signedCoins(netGold)}` : signedCoins(netGold), {
            textAlign: 'right',
            color: bound ? COLORS.textDim : netGold >= 0 ? COLORS.good : COLORS.bad,
        });
        const who = (fundingBoundBecause || []).map((title) => `'${title}'`).join(' and ');
        net.title =
            costKnown === false
                ? `Known coin change: ${signedCoins(netGold)}. Some required costs could not be priced.`
                : fundingBound
                  ? `Known coin change: ${signedCoins(netGold)}. ${who} has a coin cost that could not be fully ` +
                    `priced, so the free coins this goal was planned against may be overstated.`
                  : costFloor
                    ? `Known coin change: ${signedCoins(netGold)}. A material with no market price is counted at ` +
                      'vendor price, so the real spend is likely higher.'
                    : `Net change in coins: ${signedCoins(netGold)}`;
        row.appendChild(net);

        row.appendChild(
            span(timeKnown ? duration(timeHours) : `${duration(timeHours)}+`, {
                textAlign: 'right',
            })
        );

        return row;
    }

    // -------------------------------------------------------------------------
    // Leveling routes
    // -------------------------------------------------------------------------

    /**
     * Resolves when the replan running now finishes (at once when none is).
     * @returns {Promise<void>}
     */
    _whenIdle() {
        return this.busy && this.idle ? this.idle : Promise.resolve();
    }

    /** Wake whoever is waiting on {@link _whenIdle} */
    _settleIdle() {
        const resolve = this.resolveIdle;
        this.idle = null;
        this.resolveIdle = null;
        resolve?.();
    }

    /**
     * Search for a leveling route for one skill goal. Runs only from the Optimize route button.
     *
     * Two awaits can outlive the press: pricing every action of the skill, and the search, which yields
     * to the browser between slices. After each, the character and the request are checked again — a
     * newer press, Stop, a removed goal or a character switch leaves this run with nothing to draw.
     *
     * @param {string} goalId - The goal
     * @returns {Promise<void>}
     */
    async optimizeRoute(goalId) {
        const goal = this.goals.find((entry) => entry.id === goalId && entry.type === 'skill');
        if (!goal) return;
        const current = this._currentOperation();
        const previous = this.routes.get(goalId);
        if (previous) previous.stopRequested = true;
        const state = {
            status: 'pricing',
            objective: previous?.objective || 'fastest',
            progress: null,
            result: null,
            basis: null,
            cached: false,
            stopRequested: false,
            progressEl: null,
        };
        this.routes.set(goalId, state);
        // Still this goal's newest request, for this character, and not stopped
        const mine = () => current() && this.routes.get(goalId) === state;
        const live = () => mine() && !state.stopRequested;
        this._render();

        try {
            // A pricing already under way is waited for, not reported as missing prices
            while (this.busy) {
                await this._whenIdle();
                if (!live()) return;
            }
            if (!this.context) {
                await this.replan({ reprice: true });
                if (!live()) return;
            }
            const context = this.context;
            if (!context || typeof context.routeRates !== 'function') {
                state.status = 'error';
                state.message = 'Prices are not loaded — press Refresh, then Optimize route.';
                return;
            }

            // The pricing these rates belong to, fixed now: a Refresh during the search swaps
            // `this.pricedAt`, and stamping the finished route with the new one would hide that it is old
            const pricedAt = this.pricedAt;
            const rates = await context.routeRates(goal.skillHrid, {
                onProgress: (progress) => {
                    if (!live() || state.status !== 'pricing') return;
                    state.pricingProgress = progress;
                    this._drawRouteProgress(state);
                },
            });
            if (!live()) return;

            const skill = context.skill?.(goal.skillHrid) || {};
            // What the goals above this one have not claimed: the coins and held stock left to it
            const budget = this._routeBudget(goal.id, context);
            const gold = budget.gold;
            const input = prepareRouteInput({
                skillHrid: goal.skillHrid,
                targetLevel: goal.targetLevel,
                level: skill.level,
                experience: skill.experience,
                rates,
                table: context.levelExperienceTable,
                gold,
                heldOf: (itemHrid) => Number(budget.owned?.(itemHrid, goal.id)) || 0,
            });
            const key = routeCacheKey(input);
            let result = this.routeCache.get(key) || null;
            state.cached = Boolean(result);
            if (!result) {
                state.status = 'searching';
                this._render();
                result = await runRouteSearch(input, {
                    shouldStop: () => !live(),
                    onProgress: (progress) => {
                        state.progress = progress;
                        this._drawRouteProgress(state);
                    },
                    yieldToBrowser,
                });
                if (!mine()) return;
                if (result.status !== 'stopped') {
                    this.routeCache.set(key, result);
                    while (this.routeCache.size > ROUTE_CACHE_SIZE) {
                        this.routeCache.delete(this.routeCache.keys().next().value);
                    }
                }
            }
            state.result = result;
            state.status = result.status === 'stopped' ? 'stopped' : 'done';
            state.basis = {
                level: Number(skill.level) || 1,
                experience: Number(skill.experience) || 0,
                gold,
                pricedAt,
            };
        } catch (error) {
            if (!mine()) return;
            console.error('[GoalPlanner] Optimizing a route failed:', error);
            state.status = 'error';
            state.message = 'The route search failed — see the console.';
        } finally {
            if (mine()) this._render();
        }
    }

    /**
     * Stop a goal's running route search.
     * @param {string} goalId - The goal
     */
    stopRoute(goalId) {
        const state = this.routes.get(goalId);
        if (!state) return;
        this._stopRouteState(state);
        this._render();
    }

    /**
     * @param {Object} state - A route state
     */
    _stopRouteState(state) {
        if (state.status !== 'pricing' && state.status !== 'searching') return;
        state.stopRequested = true;
        // The search notices between slices; pricing has no slices, so it is marked now and its answer dropped
        state.status = 'stopped';
    }

    /**
     * Rewrite the progress line in place, without redrawing the panel under the player's pointer.
     * @param {Object} state - A route state
     */
    _drawRouteProgress(state) {
        if (!state.progressEl) return;
        if (state.status === 'pricing') {
            const counted = state.pricingProgress;
            state.progressEl.textContent =
                counted && counted.total > 0
                    ? `Pricing ${counted.done} of ${counted.total}…`
                    : 'Pricing every action of this skill…';
            return;
        }
        if (!state.progress) return;
        const { done, total } = state.progress;
        state.progressEl.textContent = `Searching… ${total > 0 ? Math.floor((done / total) * 100) : 0}%`;
    }

    /**
     * The leveling-route part of a skill goal's card.
     * @param {Object} goal - A skill goal
     * @param {Object|null} [plan] - The goal's plan, whose training step is the quick estimate the card shows
     * @returns {HTMLElement} The section
     */
    _routeSection(goal, plan = null) {
        const state = this.routes.get(goal.id) || null;
        const section = document.createElement('div');
        Object.assign(section.style, {
            borderTop: `1px solid ${COLORS.hairline}`,
            marginTop: '6px',
            paddingTop: '5px',
        });

        const header = document.createElement('div');
        Object.assign(header.style, { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' });
        header.appendChild(span('Leveling route', { fontWeight: 'bold' }));
        const running = state && (state.status === 'pricing' || state.status === 'searching');
        if (running) {
            const progress = span(state.status === 'pricing' ? 'Pricing every action of this skill…' : 'Searching…', {
                color: COLORS.textDim,
                fontSize: '11px',
            });
            state.progressEl = progress;
            this._drawRouteProgress(state);
            header.appendChild(progress);
            header.appendChild(button('Stop', () => this.stopRoute(goal.id)));
        } else {
            const optimize = button(state ? 'Optimize again' : 'Optimize route', () => this.optimizeRoute(goal.id));
            optimize.title =
                'Search for a sequence of actions that switches as you level: fastest, cheapest, and fastest ' +
                'within the coins you hold. Prices every action of this skill, so it only runs when pressed.';
            header.appendChild(optimize);
        }
        section.appendChild(header);

        const note = (text, color = COLORS.textDim) =>
            section.appendChild(span(text, { display: 'block', color, fontSize: '11px', marginTop: '3px' }));

        if (!state || running) return section;
        if (state.status === 'stopped') {
            note('Stopped — no route was drawn.');
            return section;
        }
        if (state.status === 'error') {
            note(state.message || 'The route search failed — see the console.', COLORS.bad);
            return section;
        }

        const result = state.result;
        if (result.status !== 'route') {
            note(result.message, result.status === 'reached' ? COLORS.good : COLORS.warn);
            return section;
        }

        const stale = this._routeStale(goal, state);
        if (stale) note(`Out of date: ${stale}. Press Optimize again.`, COLORS.warn);

        const chips = document.createElement('div');
        Object.assign(chips.style, { display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '4px 0' });
        for (const [objective, label] of Object.entries(ROUTE_OBJECTIVES)) {
            const chip = button(label, () => {
                state.objective = objective;
                this._render();
            });
            if (state.objective === objective) setButtonVariant(chip, 'primary');
            if (!result.routes[objective]) chip.style.opacity = '0.6';
            chips.appendChild(chip);
        }
        section.appendChild(chips);

        const route = result.routes[state.objective];
        if (!route) {
            note(result.unavailable[state.objective] || 'No route.', COLORS.warn);
        } else {
            for (const stage of route.stages) section.appendChild(this._routeStageRow(stage));
            section.appendChild(this._routeTotalsRow(route, result, plan));
        }

        for (const line of result.notes) note(line, COLORS.warn);
        if (result.excluded.length) {
            note(`Left out (no timed experience): ${result.excluded.map((entry) => entry.label).join(', ')}.`);
        }
        note(
            `Budget: ${formatKMB(Math.round(result.gold))} coins in hand when searched; claims by the goals above ` +
                'are not deducted. Inputs are priced as bought at the snapshot price and owned materials are not ' +
                'credited, so no stock counts twice. Switches are considered at every level; leftover XP past a ' +
                'level is carried but not compared (about one action a level), and each route shown is re-costed ' +
                'exactly.'
        );
        if (state.cached) note('Same inputs as the last search — reused its answer.');
        return section;
    }

    /**
     * The coins and held stock a goal's route may plan against: what is left after the goals above it
     * have claimed theirs, as the plan list already shows them, on the coins held now.
     * @param {string} goalId - The skill goal
     * @param {Object} [context] - The planning context
     * @returns {{gold: number, owned: Function}} The ledger view for that goal
     */
    _routeBudget(goalId, context = this.context) {
        return ledgerViewFor(this.goals, this.plans, { ...context, gold: coinsHeld() }, goalId);
    }

    /**
     * Why a drawn route no longer describes the character, if it does not.
     * @param {Object} goal - The skill goal
     * @param {Object} state - Its route state
     * @returns {string|null} The reason, or null when still current
     */
    _routeStale(goal, state) {
        const basis = state.basis;
        if (!basis) return null;
        if (basis.pricedAt !== this.pricedAt) return 'prices were refreshed since';
        const skill = (dataManager.getSkills?.() || []).find((entry) => entry.skillHrid === goal.skillHrid);
        if (skill && (skill.level !== basis.level || skill.experience !== basis.experience)) {
            return 'you have gained experience since';
        }
        // Within budget is an answer about the coins left to this goal: coins in hand, or a goal above claiming more
        if (Math.round(this._routeBudget(goal.id).gold) !== Math.round(basis.gold))
            return 'the coins left for this goal have changed since';
        return null;
    }

    /**
     * One stage of a route.
     * @param {Object} stage - From `costRoute`
     * @returns {HTMLElement} The row
     */
    _routeStageRow(stage) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0, 1fr) 76px 92px',
            gap: '6px',
            alignItems: 'baseline',
            padding: '1px 0',
        });
        row.appendChild(span('›', { color: COLORS.textDim }));

        const label = document.createElement('div');
        Object.assign(label.style, { minWidth: '0', overflowWrap: 'anywhere' });
        label.appendChild(
            span(
                `${stage.label}: ${stage.fromLevel} → ${stage.toLevel}, ` +
                    `${formatKMB(Math.round(stage.actions))} actions`
            )
        );
        const parts = [];
        if (stage.costKnown) {
            if (stage.materialCost > 0) parts.push(`materials ${formatKMB(Math.round(stage.materialCost))}`);
            if (stage.drinkCost > 0) parts.push(`drinks ${formatKMB(Math.round(stage.drinkCost))}`);
            if (stage.proceeds > 0) parts.push(`sales ${formatKMB(Math.round(stage.proceeds))}`);
            for (const tea of stage.teas || []) {
                if (tea.held > 0) parts.push(`${tea.held} of ${tea.count} teas from the bag`);
            }
        } else parts.push('cost unknown — something it uses has no price');
        if (stage.why) parts.push(stage.why);
        label.appendChild(span(parts.join(' · '), { display: 'block', color: COLORS.textDim, fontSize: '11px' }));
        row.appendChild(label);

        row.appendChild(
            span(stage.costKnown ? signedCoins(stage.goldDelta) : '?', {
                textAlign: 'right',
                color: !stage.costKnown
                    ? COLORS.textDim
                    : stage.goldDelta > 0
                      ? COLORS.good
                      : stage.goldDelta < 0
                        ? COLORS.bad
                        : COLORS.textDim,
            })
        );
        row.appendChild(span(duration(stage.timeHours), { textAlign: 'right', color: COLORS.textDim }));
        return row;
    }

    /**
     * A route's bottom line, against the quick estimate's single action.
     * @param {Object} route - From `costRoute`
     * @param {Object} result - The search result
     * @param {Object|null} [plan] - The goal's plan: its training step is the quick estimate on the card above
     * @returns {HTMLElement} The row group
     */
    _routeTotalsRow(route, result, plan = null) {
        const wrapper = document.createElement('div');
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '16px minmax(0, 1fr) 76px 92px',
            gap: '6px',
            alignItems: 'baseline',
            borderTop: `1px solid ${COLORS.hairline}`,
            marginTop: '3px',
            paddingTop: '2px',
            fontWeight: 'bold',
        });
        const { totals } = route;
        row.appendChild(span(''));
        row.appendChild(
            span(
                `Route total — ${route.stages.length} stage${route.stages.length === 1 ? '' : 's'}` +
                    (totals.costKnown ? `, lowest coins ${signedCoins(totals.lowestCash)}` : ''),
                { overflowWrap: 'anywhere' }
            )
        );
        row.appendChild(
            span(totals.costKnown ? signedCoins(totals.goldDelta) : '?', {
                textAlign: 'right',
                color: totals.costKnown ? (totals.goldDelta >= 0 ? COLORS.good : COLORS.bad) : COLORS.textDim,
            })
        );
        row.appendChild(span(duration(totals.timeHours), { textAlign: 'right' }));
        wrapper.appendChild(row);

        const baseline = result.baseline;
        if (baseline) {
            // The same single action, and the same bottom line as the quick estimate on the card above: the
            // stages alone would call a route "the same" while its time and coins differ (the search prices
            // every action afresh, volumes included, so the card's own figures can be older or looser)
            const quickStep = plan?.steps?.find((step) => step.kind === 'train' && !step.done) || null;
            const same =
                baseline.stages.length === route.stages.length &&
                route.stages.length === 1 &&
                baseline.stages[0].actionHrid === route.stages[0].actionHrid &&
                baseline.stages[0].label === route.stages[0].label &&
                sameFigures(totals, quickStep);
            const text = same
                ? 'Same as the quick estimate: one action the whole way.'
                : `Quick estimate (${baseline.stages[0].label} the whole way): ${duration(baseline.totals.timeHours)}, ` +
                  `${baseline.totals.costKnown ? signedCoins(baseline.totals.goldDelta) : 'cost unknown'}.`;
            wrapper.appendChild(span(text, { display: 'block', color: COLORS.textDim, fontSize: '11px' }));
        }
        if (!totals.costKnown) {
            wrapper.appendChild(
                span('This route uses an action with no market price on something it consumes: its cost is unknown.', {
                    display: 'block',
                    color: COLORS.warn,
                    fontSize: '11px',
                })
            );
        }
        return wrapper;
    }

    _remove() {
        // Closing stops a running plan and drops what it drew; the panel opens on the goals again
        this.roadmap?.destroy();
        this.roadmap = null;
        this.view = 'goals';
        this.roadmapEl = null;
        this.refreshEl = null;
        this.viewChips = {};
        this.detachDrag?.();
        this.detachDrag = null;
        this.detachResize?.();
        this.detachResize = null;
        this.minimizeCtl?.destroy();
        this.minimizeCtl = null;

        if (!this.panel) return;
        unregisterFloatingPanel(this.panel);
        this.panel.remove();
        this.panel = null;
        this.bodyEl = null;
        this.statusEl = null;
    }
}

/**
 * Whether two bottom lines read the same on the panel: the same time and the same coins, or both unknown.
 * Compared as shown, so two costings of one route that differ only in floating-point noise are not told apart.
 * @param {Object|null} a - A route's `totals` (`timeHours`, `goldDelta`, `costKnown`)
 * @param {Object|null} b - A plan step (`timeHours`, `goldDelta`, `costKnown`); null when there is none to compare
 * @returns {boolean}
 */
function sameFigures(a, b) {
    if (!a || !b) return false;
    if (duration(a.timeHours ?? null) !== duration(b.timeHours ?? null)) return false;
    if (a.costKnown === false || b.costKnown === false) return a.costKnown === b.costKnown;
    return signedCoins(a.goldDelta) === signedCoins(b.goldDelta);
}

/**
 * "(3h ago)" once prices are old enough that a bare clock time would read as fresh.
 * @param {number} pricedAt - When the market quotes were true
 * @returns {string} A leading-space suffix, or ''
 */
function pricedAgo(pricedAt) {
    const age = (Date.now() - pricedAt) / 1000;
    return age >= 600 ? ` (${shortDuration(age)} ago)` : '';
}

/**
 * The pricing note without the price age 3.106.0 and earlier saved in it. That age was right when the plan was
 * priced and wrong ever after; the header says how old the prices are now.
 * @param {string|undefined} note
 * @returns {string|undefined}
 */
function withoutSavedAge(note) {
    return note?.replace(/^Priced against market data from prices [^.]*\. /, '');
}

export const goalPlannerPanel = new GoalPlannerPanel();

export default goalPlannerPanel;
