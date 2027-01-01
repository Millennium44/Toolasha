/**
 * Consumables panel
 *
 * Everything the character is eating and drinking — and, in a dungeon, the
 * entry keys the runs are spending — how long it lasts, and what it would take
 * to keep it going.
 *
 * The overlay row answers "what runs out first, and when". That is the figure
 * worth watching, but it is not the figure worth acting on — when the answer is
 * "six hours", the next question is immediately "so what do I buy, and how
 * much", and the row cannot hold that. This can.
 *
 * ## The target duration is the point
 *
 * Every line is measured against a duration you pick: overnight, a day, a
 * weekend. A list of stock levels tells you what you have; the same list against
 * "last me a day" tells you what to do about it, and the two readings differ for
 * every consumable because they are consumed at different rates.
 *
 * Shortfalls are rounded up and counted from what is already held, so the figure
 * is what to buy rather than what to own. The arithmetic is in
 * `utils/consumable-forecast.js`; this module lists, sorts and draws.
 *
 * ## Tabs
 *
 * Combat · Labyrinth · Skilling. With no explicit choice the panel follows what is running (a labyrinth
 * run puts it on Labyrinth, a skill on Skilling, anything else on Combat); a chosen tab lasts until the
 * panel closes. `openTab()` is the entry the "Buy supplies" buttons on the combat page, the
 * Labyrinth entry screen and the skill panels use. The Buy-all walk row sits at the top, under the
 * tab row, and walks only the shown tab's shortfalls; a walk already under way survives a tab switch.
 *
 * Party members are shown when there are any, because a party run stops when the
 * **first** member runs dry, and that member is frequently not you.
 *
 * ## Why it lives in the UI bundle
 *
 * It reads combat data but is otherwise a panel, and the combat bundle is close
 * to its size ceiling while this one is not. The collector it reads is a
 * stateful singleton fed by the websocket, so it is declared shared in
 * `rollup.config.js` rather than imported into a second copy that would sit
 * there receiving nothing.
 */

import config from '../../core/config.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { applyTouchTarget } from '../../utils/touch-target.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import dataManager from '../../core/data-manager.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import { formatLargeNumber, formatWithSeparator } from '../../utils/formatters.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeDraggable, makeResizable, panelHeightCap } from '../../utils/floating-panel.js';
import { restoreGeometry, saveGeometry, saveOpenState, reopenIfLeftOpen } from '../../utils/panel-geometry.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import { registerEscapeClose } from '../../utils/panel-escape.js';
import {
    createFloatingWidget,
    widgetDivider,
    widgetNote,
    widgetNumberRow,
    widgetCheckboxRow,
} from '../../utils/floating-widget.js';
import { shortDuration, itemIcon, linkToMarketplace, ROW_COLORS } from '../../utils/overlay-format.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { getItemPrices } from '../../utils/market-data.js';
import { showToast } from '../../utils/toast.js';
import { currentTarget, cycleTarget, loadTarget } from '../../utils/consumable-target.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { cannotBuy, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { onServerNotice, SALE_REFUSAL_KEYS } from '../../utils/server-notices.js';
import {
    MODAL_SELECTOR,
    isButtonDisabled,
    modalQuantity,
    buyFormKind,
    findBuyConfirmButton,
    walkPostAllowed,
    buyModalIdentityProblem,
} from '../../utils/market-modal.js';
import connectionState from '../../core/connection-state.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import {
    forecast,
    forecastAll,
    withBuyOrders,
    ownBuyOrders,
    firstToRunOut,
    costPerDaySides,
    refillFor,
    refillAll,
    drinkRatePerDay,
    buyStrategy,
} from '../../utils/consumable-forecast.js';
import { dungeonEntryKey, heldInInventory } from '../../utils/dungeon-key-forecast.js';
import {
    describeKeyCostCached,
    dropKeyCostCache,
    partyKeyCounts,
    keyRowsForData,
    withLiveCounts,
    chestKeyForEntryKey,
} from '../../utils/dungeon-party-keys.js';
import {
    actionTypeLabel,
    configuredBuyPrice,
    isSkillingActionType,
    runningActionTypeHrid,
    skillingActionTypes,
    skillingConsumables,
} from '../../utils/skilling-consumables.js';
import { sortActionTypes } from '../../utils/action-type-order.js';
import {
    buildReadiness,
    keyReadiness,
    memberLimit,
    memberReadiness,
    mergePartyRoster,
    formatKeyShortfalls,
    nextRunStep,
    parseRunsPlanned,
    typicalRunSeconds,
    MAX_RUNS_PLANNED,
} from '../../utils/dungeon-readiness.js';
import { chestsPerCompletion } from '../../utils/dungeon-chest-luck.js';
import {
    KEY_PRICING_MODES,
    KEY_PRICING_SETTING,
    invalidateKeyCostCache,
    resolveKeyPricing,
} from '../../utils/key-cost.js';
import { partyLintWarnings } from '../../utils/party-lint.js';
import { combatLevel } from '../../utils/combat-level.js';
import { registerCommand } from '../../utils/command-registry.js';
import {
    resolveSupplyHrids,
    readSupplyCounts,
    bestOwnedTier,
    pickedSupplyHrid,
    isNonePicked,
    SUPPLY_KINDS,
} from '../combat/labyrinth-supplies.js';
import {
    rushFloorTable,
    preserveChance,
    observedUse,
    burnSummary,
    torchesPerFloor,
    sparkText,
    measuredRuns,
    floorSummary,
    recordedFloorNumbers,
} from '../combat/labyrinth-run-ledger-math.js';
import {
    beaconPayoff,
    bandName,
    lootPriceFrom,
    payoffSentence,
    MIN_PAYOFF_RUNS,
    PAIR_DAYS,
} from '../combat/labyrinth-beacon-payoff.js';
import { labCapacity, labPerRunNeed, labShortfall } from '../combat/labyrinth-stock-target.js';
import { labyrinthPickedCrates } from '../../utils/labyrinth-session.js';
import { rushFloorVerdict } from '../combat/labyrinth-rush-floor-verdict.js';
import { labyrinthRulesNow } from '../combat/labyrinth-rules.js';
import storage from '../../core/storage.js';
import { runInBackground } from '../../utils/background-work.js';
import { createAutofillManager } from '../../utils/marketplace-autofill.js';
import { estimateFillSeconds } from '../../utils/order-book.js';
import { openShoppingList } from './consumables-shopping-list.js';
import combatStatsDataCollector from '../combat-stats/combat-stats-data-collector.js';
import { calculatePlayerStats } from '../combat-stats/combat-stats-calculator.js';
import {
    craftPlannerHandoff,
    expectedValueCalculator,
    missingMaterialsButton,
    queueLengthEstimator,
} from '../../utils/bundle-bridge.js';
import { DUNGEON_CHEST_CHEST_KEYS, DUNGEON_CHEST_ENTRY_KEYS } from '../../utils/dungeon-keys.js';
import { getDrinkConcentration } from '../../utils/tea-parser.js';
import { readScoped, readScopedChecked, writeScoped, characterKey } from '../../utils/character-key.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { currentBuildEntries, fromCurrentBuild } from '../../utils/script-version.js';
import { entriesOf } from '../../utils/cleared-record.js';
import { isClearRun } from '../../utils/dungeon-run-result.js';

/**
 * The cleared runs of a stored run history, which is all that food planning reads.
 * @param {*} runs - The stored `allRuns` value
 * @returns {Array<Object>} Clears only; an empty list for anything unreadable
 */
function clearsOnly(runs) {
    return Array.isArray(runs) ? runs.filter(isClearRun) : [];
}

const PANEL_ID = 'toolasha-consumables-panel';

/**
 * A member's burn forecast reduced to the one number the readiness card reads.
 *
 * The card takes the soonest-empty slot per member (`memberReadiness`), so that
 * is what the memo has to notice moving. Rounded to a minute: consumption rates
 * are measured, so the raw figure jitters in its last decimals every refresh
 * and an exact stamp would defeat the memo entirely.
 *
 * @param {Array<Object>|null} forecasts - As `consumable-forecast` normalised them
 * @returns {string} `'-'` when nothing was measured
 */
function burnStamp(forecasts) {
    if (!Array.isArray(forecasts) || !forecasts.length) return '-';

    const unknownRates = forecasts.filter((entry) => entry?.rateKnown === false).length;
    let soonest = null;
    for (const entry of forecasts) {
        if (!Number.isFinite(entry?.secondsLeft)) continue;
        if (!soonest || entry.secondsLeft < soonest.secondsLeft) soonest = entry;
    }
    if (!soonest) return unknownRates ? `?${unknownRates}` : '-';
    // The limiter's name is on the card too, so a swap of which slot empties
    // first has to invalidate even when the countdown lands on the same minute
    const stamp = `${soonest.name || soonest.itemHrid || ''}@${Math.round(soonest.secondsLeft / 60)}`;
    return unknownRates ? `${stamp}?${unknownRates}` : stamp;
}

/**
 * A missing market quote stays visible in the daily total.
 * @param {number|null} amount - Cost at one side of the market
 * @param {number} [unpriced] - Consumed items with no quote at this side
 * @param {number} [unknownRate] - Items without a usable consumption estimate
 * @param {number} [estimated] - Items priced from the game's value map, not a listing
 * @returns {string}
 */
function formatConsumableCostSide(amount, unpriced = 0, unknownRate = 0, estimated = 0) {
    const total = amount === null ? '—' : formatLargeNumber(Math.round(amount));
    const notes = [
        unpriced ? `${unpriced} unpriced` : '',
        unknownRate ? `${unknownRate} rate unknown` : '',
        estimated ? `${estimated} estimated` : '',
    ].filter(Boolean);
    return notes.length ? `${total} (${notes.join(', ')})` : total;
}

/**
 * A restock total with its unpriced items on its face, so a partial sum is never read as the whole bill.
 * @param {number} cost - Coins for the items that have a price
 * @param {number} [unpriced] - Items to buy that have no price; they are not in `cost`
 * @param {number} [estimated] - Priced items whose price is a value-map stand-in
 * @returns {string} e.g. `2K`, `~2K`, `2K (1 unpriced)`, or `— (2 unpriced)` when nothing was priced
 */
function formatRestockCost(cost, unpriced = 0, estimated = 0) {
    const nothingPriced = unpriced > 0 && !(cost > 0);
    const total = nothingPriced ? '—' : `${estimated ? '~' : ''}${formatLargeNumber(Math.round(cost))}`;
    return unpriced ? `${total} (${unpriced} unpriced)` : total;
}

/**
 * The Buy-all walk's floating control — outside the panel, which hides itself to
 * go shopping, so the walk's next step and its rules stay reachable while the
 * marketplace is up.
 */
const BUY_CHIP_ID = 'toolasha-lab-buy-next';
const BUY_WIDGET_POSITION_KEY = 'consumablesBuyWidgetPosition';
/** How long the Buy button stays disabled after it replaces Opening/Next */
const BUY_ARM_MS = 500;
/** How often a walk step looks at the game's modal */
const BUY_STEP_POLL_MS = 200;
/** How long the form may take to show up after its button was pressed */
const BUY_FORM_WAIT_MS = 8000;
/** How long after our confirm press a server refusal is still taken to be the answer to it */
const BUY_REFUSAL_WINDOW_MS = 10000;
/** How long after the form closes the game has to show the purchase before it counts as not bought */
const BUY_PROOF_WAIT_MS = 8000;
/** A press that would go out later than this after the player's own click is handed back instead */
const BUY_PRESS_MAX_LAG_MS = 100;
/** How long after a press a rise in what is held can still be that press arriving (a listing row never expires) */
const BUY_RISE_PROOF_MS = 60000;

/**
 * How the idle plan's pins treat a value left behind by the pre-scoping build.
 *
 * Discarded rather than adopted: a loadout name and a simmed zone key only mean
 * anything inside the character they were chosen on, so handing them to anyone
 * is the leak rather than a rescue of the main's data.
 */
const DISCARD_LEGACY = { migrate: 'discard' };

/**
 * The rules the Buy-all walk decides by, editable from its own widget.
 *
 * The same settings the row-by-row recommendation reads, rather than a copy:
 * the moment you want to change one of these is the moment you are watching the
 * walk open the wrong form.
 */
const BUY_TUNABLES = [
    {
        key: 'market_consumableBuyMaxSpreadPct',
        fallback: 2,
        label: 'Buy instantly when the spread is under',
        suffix: '%',
        title: 'When the best ask and the best bid are within this percentage of each other, a buy order saves a sliver and costs a wait. 0 turns the rule off.',
    },
    {
        key: 'market_consumableBuyMinSaving',
        fallback: 0,
        label: 'Buy instantly when an order saves under',
        suffix: 'coins',
        title: 'The same idea in coins: what waiting at the bid would save over paying the ask, across the whole restock. 0 turns the rule off.',
    },
    {
        key: 'market_consumableBuyMinOrderValue',
        fallback: 0,
        label: 'Buy instantly when the order is worth under',
        suffix: 'coins',
        title: 'Restocks worth less than this (bid × count) are bought outright rather than using up a buy-order slot. 0 turns the rule off.',
    },
    {
        key: 'market_consumableBuyInstantWithinHours',
        fallback: 24,
        label: 'Buy instantly when it runs out within',
        suffix: 'hours',
        title: 'An item that is out, or runs out within this many hours, is bought outright rather than waited for on an order. 0 turns the rule off.',
    },
];
const GEOMETRY_KEY = 'consumablesPanel';
const DEFAULT_PANEL = { width: 520, height: 420 };

/**
 * Body widths, in px, either side of which the item rows are drawn on two lines.
 * The one-line row needs ~420 px for its fixed columns before the name gets any
 * room, so under {@link NARROW_BELOW_PX} the name vanishes and Lasts runs off the
 * edge. Two numbers rather than one so a scrollbar appearing (which takes ~15 px
 * and happens because the stacked rows are taller) cannot flip the layout back
 * and forth: it stays as it was between them.
 */
const NARROW_BELOW_PX = 440;
const WIDE_FROM_PX = 470;
const REFRESH_MS = 5000;
const DEFAULT_PANEL_GUTTER = 8;

/**
 * Where a panel with no saved position should open.
 *
 * The game navigation and character controls occupy the viewport edges, so a
 * fixed upper-left default obscures controls on both desktop and mobile. Center
 * the fresh panel in the visible area; `restoreGeometry` still applies a saved
 * position afterwards.
 * @returns {{left: number, top: number}}
 */
function centeredPanelPosition() {
    const visual = window.visualViewport;
    const useVisual =
        visual && visual.width > 0 && visual.height > 0 && (!Number.isFinite(visual.scale) || visual.scale <= 1.01);
    const viewport = useVisual
        ? { width: Math.min(window.innerWidth, visual.width), height: Math.min(window.innerHeight, visual.height) }
        : { width: window.innerWidth, height: window.innerHeight };
    // The panel uses content-box sizing with a 1px border on each side.
    const width = Math.min(DEFAULT_PANEL.width, viewport.width * 0.92) + 2;
    const height = Math.min(DEFAULT_PANEL.height, viewport.height * 0.8) + 2;
    const gutterX = Math.min(DEFAULT_PANEL_GUTTER, viewport.width / 2);
    const gutterY = Math.min(DEFAULT_PANEL_GUTTER, viewport.height / 2);
    const left = Math.min(
        Math.max(gutterX, (viewport.width - width) / 2),
        Math.max(gutterX, viewport.width - width - gutterX)
    );
    const top = Math.min(
        Math.max(gutterY, (viewport.height - height) / 2),
        Math.max(gutterY, viewport.height - height - gutterY)
    );
    return { left: Math.round(left), top: Math.round(top) };
}

/**
 * How many runs the readiness card is sized for, and what the header button
 * cycles through.
 *
 * The old default of five was smaller than any stock anybody actually holds: a
 * food pile good for thousands of runs and a key pile in the thousands both
 * came back "covers 5", which is the card answering a question nobody asked.
 * The plan is only informative when it reaches far enough to touch something.
 *
 * A hundred is a day of continuous dungeoning at the run lengths this card
 * already measures — `typicalRunSeconds` puts a party dungeon run in the
 * ten-minute range, so 144 runs is a full day and a hundred is the round
 * figure just inside it. That also lines the card up with the rest of the
 * panel, whose consumable target defaults to one day: both halves now plan
 * against the same horizon instead of quietly disagreeing by a factor of
 * thirty.
 *
 * Every step the old list offered is still in this one, so a target somebody
 * has already picked keeps working and keeps cycling from where it is.
 *
 * The ladder stays roughly geometric rather than filling in the linear middle
 * (75, 200, 300, 400) now that any count can be typed: a preset list is for
 * reaching the right *order of magnitude* in one or two clicks, and an exact
 * figure — four keys, 2,753 runs of food — is a thing to type, not a thing to
 * click twelve times towards. Ten steps that span 1 to 1000 do that; ten steps
 * that span 5 to 500 spend four of themselves inside one decade and still
 * cannot reach either end.
 */
const DUNGEON_RUN_STEPS = [1, 3, 5, 10, 25, 50, 100, 250, 500, 1000];
const DEFAULT_DUNGEON_RUNS = 100;

/**
 * What each stored key pricing mode is called on the card's chip.
 *
 * Short enough for a chip, and deliberately the same vocabulary the Settings
 * page uses, so somebody who cycles the chip and then goes looking for the
 * setting recognises what they changed.
 */
const KEY_PRICING_LABELS = {
    ask: 'ask',
    bid: 'bid',
    synced: 'synced',
    craft: 'craft cost',
};

/** The panel's tabs, in order */
/** The running action type that puts the panel on its Labyrinth tab */
const LABYRINTH_ACTION_TYPE = '/action_types/labyrinth';

const PANEL_TABS = [
    { id: 'combat', label: 'Combat' },
    { id: 'labyrinth', label: 'Labyrinth' },
    { id: 'skilling', label: 'Skilling' },
];

const COLORS = {
    background: GAME_COLORS.background,
    border: GAME_COLORS.border,
    text: GAME_COLORS.text,
    textDim: GAME_COLORS.textDim,
    // Chrome (titles, headings, controls) is neutral; the green marks data worth noticing
    accent: GAME_COLORS.text,
    dataAccent: '#7fd6a3',
};

/**
 * Who is logged in, for the reads whose answers must not outlive them.
 * @returns {string|null} The character id, or null before login
 */
function currentCharacterId() {
    return dataManager.getCurrentCharacterId?.() ?? null;
}

class ConsumablesPanel {
    constructor() {
        this.panel = null;
        this.bodyEl = null;
        this.refreshId = null;
        /** This panel's place in the shared Escape-to-close stack, while open */
        this._escapeReg = null;
        /** The Buy-all walk's floating control, and what it is offering */
        this.buyWidget = null;
        this._buyWidgetPosition = null;
        this._buyWidgetHidden = false;
        this._buySettingsOpen = false;
        this.buySettingsButton = null;
        /** One entry per section with a walkable shortfall, rebuilt every render */
        this._buyQueues = [];
        /** What "Plan these" would plan: your own shortfall as the last render drew it, and whose it is */
        this._planShort = { who: null, rows: [], unrated: 0, sections: 0 };
        /** What the last "Plan these" press did: `{who, tab, text}` */
        this._planNote = null;
        this._planBusy = false;
        this._buySource = null;
        /** The walk's open item: its form, whether the game's confirm may be pressed for it. Null between items. */
        this._buyStep = null;
        /** What happened to the last item (closed unbought, skipped), shown until the next one opens */
        this._buyNote = '';
        /** Listing ids already taken as proof of one of this walk's purchases, so none proves two */
        this._buyClaimedIds = new Set();
        /** The dataManager subscriptions that watch for purchases, while any purchase is unproven */
        this._buyProofHandlers = null;
        /**
         * Bumped on every `reloadIdlePins()` call. The pins are read with two
         * awaited `readScoped` calls, and `character_switched` fires a fresh
         * call on every switch with no way to cancel whichever call is already
         * in flight — two switches close enough together interleave their
         * awaits, and storage does not promise to resolve them in call order.
         * Without this, an older call's answer can land after a newer one and
         * overwrite the pins with the departed character's values, which the
         * idle plan then silently plans against under the *arriving*
         * character's name. Mirrors `consumable-target.js`'s `loadTarget`.
         */
        this._idlePinsGeneration = 0;
        /**
         * The action type the panel is pointed at, or null to follow whatever is
         * running. Session-only, never stored: it names a skill this character
         * may not train, so it is dropped with the idle pins on a switch.
         */
        this._skillPin = null;
        /** The tab the player chose (combat | labyrinth | skilling), or null to follow what is running. Session-only. */
        this._tab = null;
        /** Whether the body is narrow enough for two-line item rows; read off its width each render */
        this._narrow = false;
        /**
         * Whose `_labFightAttempts` pool is in hand.
         *
         * The pool is read lazily on the first rush-floor draw and nothing
         * re-reads it, so it has to say who it belongs to or it outlives them.
         */
        this._labFightAttemptsOwner = null;
        /** The storage key `_ledgerRuns` was read under, which says whose runs they are */
        this._ledgerKey = null;
        /** Whether the beacon payoff lines show the figures behind them */
        this._beaconDetails = false;
        /** The expected-value calculator is being started, and whether the last start came to nothing */
        this._evStarting = false;
        this._evFailed = false;
        /** Same purpose as `_idlePinsGeneration`, for `_refreshStoredReadings()` */
        this._storedReadingsGeneration = 0;
        // The entry key's buy-versus-craft costing lives in utils/dungeon-party-keys.js
        dropKeyCostCache();
        // The same mechanism the missing-materials features use: park a quantity,
        // and the buy modal fills itself in when it appears
        this.autofill = createAutofillManager('Consumables');
        this.autofill.initialize?.();
    }

    /**
     * Open the panel, or raise it if it is already up.
     * @param {Object} [options] - `remember: false` when reopening at start-up,
     *   so restoring a panel is not itself recorded as opening one
     */
    show({ remember = true } = {}) {
        if (remember) saveOpenState(GEOMETRY_KEY, true);
        // Opening the panel is asking for its controls back, the Buy-all widget
        // included — a ✕ hides it for this visit, not for good
        this._buyWidgetHidden = false;
        this._refreshStoredReadings();
        if (this.panel && document.body.contains(this.panel)) {
            bringPanelToFront(this.panel);
            // Escape's idea of "in front" has to follow the eye's
            this._escapeReg?.raise();
            return;
        }
        // Held but no longer in the document — torn down rather than abandoned,
        // or its refresh timer and its listeners would still be running and each
        // reopen would leave another set behind
        if (this.panel) this._remove();
        this._create();
        // A new panel opens at the base z-index, which is *underneath* every
        // panel raised since the page loaded — so the panel you just asked for
        // appears behind the ones you did not
        bringPanelToFront(this.panel);
        this._subscribePulls();
    }

    /**
     * Watch for a live-safe sync pull replacing the sim's stored consumable rates under an open panel.
     * The panel re-reads them only when shown, so a pull landing while it is up would otherwise leave
     * the idle plan rating food against the replaced rates until the next open.
     * @returns {void}
     */
    _subscribePulls() {
        if (this._unsubscribePulls) return;
        this._unsubscribePulls = onSyncPullApplied((written) => {
            const landed = written?.combatExport || [];
            if (
                !this.panel ||
                !(
                    landed.includes(characterKey('simConsumableRates')) ||
                    landed.includes(characterKey('simConsumableRatesByZone'))
                )
            ) {
                return;
            }
            // Redraws on its own when the reread readings differ and the panel is open
            return this._refreshStoredReadings();
        });
    }

    /**
     * Re-read what other modules write while the panel is closed — the sim's
     * measured consumable rates and the lab run ledger — so a finished sim
     * rates the idle plan's food on the panel's next open rather than on the
     * next page load.
     *
     * The dungeon run history and the captured profiles are here for the same
     * reason and a sharper one: opening a party member's profile in game is the
     * one action that turns their readiness line from unknown into known, and a
     * card that needed a page reload to notice would teach the player it does
     * not work.
     */
    async _refreshStoredReadings() {
        const started = (this._storedReadingsGeneration += 1);
        try {
            const [storedRates, storedByZone, ledger, storedRuns, profiles] = await Promise.all([
                readScoped('simConsumableRates', 'combatExport', null).catch(() => null),
                readScoped('simConsumableRatesByZone', 'combatExport', {}).catch(() => ({})),
                this._readLedger(),
                storage.getJSON('allRuns', 'unifiedRuns', []).catch(() => []),
                storage.getJSON('profile_list', 'combatExport', []).catch(() => []),
            ]);
            // Clears only: a failed or canceled attempt is no run length to plan food by
            const runs = clearsOnly(storedRuns);
            // A newer call — this panel shown again for a different character
            // before this one's reads landed — already applied its own answer;
            // this one belongs to a character the panel has since left
            if (started !== this._storedReadingsGeneration) return;
            // A sim rate outlives the engine that produced it. A build that
            // changes how a fight resolves changes how fast that fight eats
            // food, so a rate saved under an older build is dropped rather than
            // rated against today's plan: the panel then reads as unsimmed,
            // which is what it is, and one sim restores it
            const rates = fromCurrentBuild(storedRates) ? storedRates : null;
            const byZone = currentBuildEntries(storedByZone);
            const changed =
                JSON.stringify(rates) !== JSON.stringify(this._simRates) ||
                JSON.stringify(byZone) !== JSON.stringify(this._simRatesByZone) ||
                JSON.stringify(ledger.runs) !== JSON.stringify(this._ledgerRuns) ||
                JSON.stringify(runs) !== JSON.stringify(this._dungeonHistory) ||
                JSON.stringify(profiles) !== JSON.stringify(this._profiles);
            this._simRates = rates;
            this._simRatesByZone = byZone || {};
            this._holdLedger(ledger);
            this._dungeonHistory = runs || [];
            this._profiles = profiles || [];
            // A refreshed profile list or run history changes what the card
            // says without changing its signature's shape, so the memo goes
            if (changed) this._readinessMemo = null;
            if (changed && this.panel) this._render();
        } catch {
            // Stale readings render exactly what the last open rendered
        }
    }

    /**
     * This character's labyrinth run ledger. An unreadable store is not an empty ledger: taken for one, the
     * Labyrinth block would size its buys by what a run can carry instead of what the runs used, so a failed
     * read answers with the ledger already held, when it is this character's.
     *
     * @returns {Promise<{key: string, runs: Array<Object>}>}
     * @private
     */
    async _readLedger() {
        const key = characterKey('labyrinthRunLedger');
        const read = await readScopedChecked('labyrinthRunLedger', 'labyrinth').catch(() => ({ ok: false }));
        if (read.ok) return { key, runs: Array.isArray(read.value) ? read.value : [] };
        return { key, runs: (this._ledgerKey === key && this._ledgerRuns) || [] };
    }

    /**
     * @param {{key: string, runs: Array<Object>}} ledger - From `_readLedger`
     * @private
     */
    _holdLedger({ key, runs }) {
        this._ledgerKey = key;
        this._ledgerRuns = runs;
    }

    /**
     * Read the recorded dungeon runs once feature startup is out of the way.
     *
     * @returns {Promise<void>} Resolves when the read has been applied or stood down; never rejects
     * @private
     */
    _loadDungeonHistoryLater() {
        const generation = this._storedReadingsGeneration;
        return runInBackground('consumablesRunHistory', async () => {
            const stored = await storage.getJSON('allRuns', 'unifiedRuns', null).catch(() => null);
            // Unreadable is not empty: keep what is held
            if (!Array.isArray(stored)) return;
            if (generation !== this._storedReadingsGeneration) return;
            this._dungeonHistory = clearsOnly(stored);
            this._readinessMemo = null;
            if (this.panel) this._render();
        });
    }

    hide({ remember = true } = {}) {
        if (remember) saveOpenState(GEOMETRY_KEY, false);
        // A tab chosen by a click or a Buy supplies press lasts while the panel is up; the next
        // opening follows what is running again, so one lab press does not pin every later open
        this._tab = null;
        this._remove();
        // A running walk keeps its control; nothing else does
        this._syncBuyWidget();
    }

    toggle() {
        if (this.panel) this.hide();
        else this.show();
    }

    /** Reopen if the page was left with this panel up */
    restore() {
        reopenIfLeftOpen(GEOMETRY_KEY, () => this.show({ remember: false }));
    }

    /** Read back the duration everything is measured against */
    async loadSettings() {
        await loadTarget(() => this._render());
        this._labRuns = Number(await storage.get('consumablesLabRuns', 'settings', 5)) || 5;
        this._buyWidgetPosition = await storage.get(BUY_WIDGET_POSITION_KEY, 'settings', null);
        // The idle plan's pins: which loadout to plan for, which simmed zone rates its food
        await this.reloadIdlePins();
        // The sims' measured consumable use, for rating food while idle
        // Older builds' rates are dropped here for the same reason
        // `_refreshStoredReadings` drops them
        const storedRates = await readScoped('simConsumableRates', 'combatExport', null).catch(() => null);
        this._simRates = fromCurrentBuild(storedRates) ? storedRates : null;
        this._simRatesByZone = currentBuildEntries(
            await readScoped('simConsumableRatesByZone', 'combatExport', {}).catch(() => ({}))
        );
        this._holdLedger(await this._readLedger());
        // The dungeon readiness card: how many runs to plan for, the recorded
        // run history that turns "hours of food" into "runs of food", and the
        // captured profiles that are the only pre-run window onto anybody else
        // Through the same validator the typed box uses: a stored value is not
        // more trustworthy than a typed one — it *was* a typed one, and a
        // hand-edited setting could be anything
        // Whether the craft route's materials list also covers the chest keys; off by default
        this._craftChestKeys = (await storage.get('consumablesCraftChestKeys', 'settings', false)) === true;
        this._dungeonRuns =
            parseRunsPlanned(await storage.get('consumablesDungeonRuns', 'settings', DEFAULT_DUNGEON_RUNS)) ??
            DEFAULT_DUNGEON_RUNS;
        // The run history is the whole dungeon ledger and one of the biggest reads of the start, so it is
        // read after feature startup instead. Nothing draws from it before the panel is shown, and `show()`
        // re-reads it anyway; a read that loses that race (the panel's own refresh landed first) stands down
        // rather than put an older answer over a newer one, and a failed read leaves the history as it was
        // instead of replacing it with an empty one.
        this._loadDungeonHistoryLater();
        this._profiles = (await storage.getJSON('profile_list', 'combatExport', []).catch(() => [])) || [];
        // Everything the readiness memo is a function of has just been re-read.
        // The key costing goes with it: a craft cost is this character's own —
        // artisan tea, efficiency and gear all move it — so an alt must not
        // inherit the figure priced for whoever was logged in before.
        this._readinessMemo = null;
        dropKeyCostCache();
    }

    /**
     * Re-read the idle plan's two pins for whoever is logged in now.
     *
     * Both name something that exists only inside one character: the loadout
     * pin is a name out of *that* character's combat loadouts, and the zone pin
     * indexes *that* character's `simConsumableRatesByZone` — which is already
     * character-scoped. Under the old bare keys the pins followed the account,
     * so an alt planned against a loadout it does not have (silently falling
     * back to its first) and against a zone it has never simmed (drawn
     * "(unsimmed)"). `migrate: 'discard'` for the same reason the combat target
     * uses it: inheriting the other character's pin IS the leak.
     *
     * Reloaded on every switch, because a pin read once at start-up is the same
     * leak arriving a little later.
     */
    async reloadIdlePins() {
        const started = (this._idlePinsGeneration += 1);
        // Synchronously, before the first await: the arriving character is not
        // looking at the departing character's skill
        this._skillPin = null;
        this._tab = null;
        try {
            const loadoutName = await readScoped('consumablesIdleLoadout', 'settings', null, DISCARD_LEGACY);
            if (started !== this._idlePinsGeneration) return; // A newer switch already started its own read
            const zoneKey = (await readScoped('consumablesIdleZone', 'settings', null, DISCARD_LEGACY)) || 'last';
            if (started !== this._idlePinsGeneration) return; // Superseded between the two awaits

            this._idleLoadoutName = loadoutName;
            this._idleZoneKey = zoneKey;
            this._readinessMemo = null;
        } catch (error) {
            console.error('[Consumables] Reading the idle plan pins failed:', error);
        }
    }

    /**
     * Pin the loadout the idle plan is drawn from, for this character only.
     * @param {string} value - A loadout name out of this character's snapshots
     */
    pinIdleLoadout(value) {
        this._idleLoadoutName = value;
        writeScoped('consumablesIdleLoadout', value, 'settings').catch((error) => {
            console.error('[Consumables] Saving the idle loadout pin failed:', error);
        });
    }

    /**
     * Pin the simmed zone whose measured rates price the idle plan's food.
     * @param {string} value - A zone key out of this character's sim results
     */
    pinIdleZone(value) {
        this._idleZoneKey = value;
        writeScoped('consumablesIdleZone', value, 'settings').catch((error) => {
            console.error('[Consumables] Saving the idle zone pin failed:', error);
        });
    }

    /** The duration everything is measured against */
    get target() {
        return currentTarget();
    }

    /**
     * Every player's consumables, the current character first.
     *
     * A party run stops when the first member runs dry, and that member is
     * frequently not you — so party members are listed rather than summarised
     * away.
     *
     * @returns {Array<{name: string, isCurrent: boolean, forecasts: Array<Object>}>}
     */
    _players() {
        const data = combatStatsDataCollector.getLatestData();
        if (!data?.players?.length) return [];

        const duration = data.durationSeconds || 0;
        // Each player's stats once: the key rows below need yours for the clear rate
        const statsByPlayer = new Map(data.players.map((player) => [player, calculatePlayerStats(player, duration)]));
        const statsOf = (player) => statsByPlayer.get(player);

        // The dungeon's entry key for everyone who has a count to show — yours from
        // the bag, a member's from the party's key-count message, and none for a
        // member nobody has stated — and your chest key, which is shown and costed
        // but is never in `forecasts`: running out of it stops nothing
        const keys = keyRowsForData(data, statsOf).rows;

        return data.players
            .map((player) => {
                const stats = statsOf(player);
                const forecasts = forecastAll(
                    this._liveCounts(this._exactRates(stats?.consumableBreakdown, player), player),
                    (hrid) => getItemPrices(hrid),
                    {
                        keepOrder: true,
                    }
                );

                const keyRows = keys.get(player);
                if (keyRows?.entry) forecasts.push(keyRows.entry);

                // Only your own entries: the listings are this character's, never a party member's
                const mine = !!player.isCurrentPlayer;
                const listings = mine ? dataManager.getMarketListings?.() : null;
                const own = (entry) => (mine && entry ? withBuyOrders(entry, listings) : entry);

                return {
                    name: player.name || 'Unknown',
                    isCurrent: mine,
                    forecasts: forecasts.map(own),
                    chestKey: own(keyRows?.chest || null),
                };
            })
            .filter((entry) => entry.forecasts.length || entry.chestKey)
            .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
    }

    /** How many runs the readiness card is sized for */
    get dungeonRuns() {
        return this._dungeonRuns || DEFAULT_DUNGEON_RUNS;
    }

    /**
     * Adopt a run target and remember it, the way the labyrinth block does.
     *
     * The one place the plan is written, so the cycle and the typed box cannot
     * drift on what counts as valid or on what gets stored. A value the
     * validator rejects is not written and not applied: the stored plan is left
     * exactly as it was, which is what makes a mistyped entry harmless.
     *
     * @param {string|number} value - A typed or cycled run count
     * @returns {boolean} Whether it was accepted
     */
    _setDungeonRuns(value) {
        const runs = parseRunsPlanned(value);
        if (runs === null) return false;
        this._dungeonRuns = runs;
        this._readinessMemo = null;
        storage.set('consumablesDungeonRuns', runs, 'settings').catch(() => {});
        this._render();
        return true;
    }

    /**
     * Cycle the run target up to the next preset.
     *
     * A typed target is almost never one of the steps, so the cycle steps up
     * *past* where the plan is rather than looking its index up — see
     * `nextRunStep`. That keeps the button useful after a number was typed
     * instead of silently discarding it back to the bottom of the ladder.
     */
    _cycleDungeonRuns() {
        this._setDungeonRuns(nextRunStep(this.dungeonRuns, DUNGEON_RUN_STEPS));
    }

    /**
     * The inline editor for the run target.
     *
     * An input in the heading rather than `window.prompt`, which a userscript
     * context blocks often enough to be unreliable — the same call the layout
     * bar and the market watchlist chips both make. Seeded with the current
     * plan, so a glance-and-Enter changes nothing and typing over the seed is
     * the case somebody opened it for. Enter commits, Escape leaves the plan
     * untouched, and blur commits the way the other two editors do.
     *
     * The chip beside it still cycles, so nothing got slower for anybody who
     * was happy clicking through the presets.
     *
     * @param {HTMLElement} heading - The card heading to draw the input into
     */
    _editDungeonRuns(heading) {
        if (heading.querySelector('input')) return;

        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = 'numeric';
        input.value = String(this.dungeonRuns);
        input.title = `How many runs to check against — 1 to ${formatWithSeparator(MAX_RUNS_PLANNED)}`;
        Object.assign(input.style, {
            background: 'rgba(255, 255, 255, 0.06)',
            border: `1px solid ${COLORS.border}`,
            borderRadius: '3px',
            color: COLORS.text,
            fontSize: '11px',
            padding: '1px 4px',
            width: '64px',
        });

        let settled = false;
        const commit = () => {
            if (settled) return;
            settled = true;
            // A rejected entry is not an instruction to change anything, so the
            // box simply closes and the card redraws the plan it already had
            if (!this._setDungeonRuns(input.value)) {
                input.remove();
                this._render();
            }
        };

        input.addEventListener('click', (event) => event.stopPropagation());
        input.addEventListener('keydown', (event) => {
            // Kept off the game, which listens for keys on the document
            event.stopPropagation();
            if (event.key === 'Enter') commit();
            else if (event.key === 'Escape') {
                settled = true;
                input.remove();
                this._render();
            }
        });
        input.addEventListener('blur', () => commit());

        heading.appendChild(input);
        input.focus();
        input.select();
    }

    /**
     * What one entry key costs to buy and to craft, cached for a minute.
     *
     * `describeKeyCost` reads the recipe's action stats against this
     * character's own efficiency and artisan bonus, which is more than a panel
     * that redraws every five seconds should redo on every tick — and the
     * answer moves only when the market does. A minute is short enough that a
     * key bought mid-session reprices, long enough that the redraw clock never
     * pays for it.
     *
     * @param {string|null} keyHrid - The dungeon's entry key
     * @returns {Object|null} From `describeKeyCost`, or null when it cannot run
     */
    _keyCost(keyHrid) {
        return describeKeyCostCached(keyHrid);
    }

    /**
     * The key pricing mode as stored, resolved so an unknown value has a name.
     * @returns {string} One of `KEY_PRICING_MODES`
     */
    _keyPricingMode() {
        return resolveKeyPricing().setting;
    }

    /**
     * Move the key pricing setting on to the next mode.
     *
     * This writes the same `profitCalc_keyPricingMode` the Settings page writes
     * — there is no per-panel copy of it, because a card that valued keys
     * differently from net worth and the ROI board would be the disagreement
     * this whole setting exists to prevent. The chip says so on its face and in
     * its tooltip; see `_keyPricingChip`.
     *
     * The costing is cached on both sides of the bundle boundary, so both
     * caches are dropped here rather than waiting out their minute: the shared
     * craft-basis memo in `key-cost.js`, and this panel's own. The readiness
     * memo goes with them because its signature is a function of the costing.
     */
    _cycleKeyPricingMode() {
        const modes = KEY_PRICING_MODES;
        // `indexOf` of an unrecognised stored value is -1, which lands on the
        // first mode — the same place `resolveKeyPricing` puts it
        const next = modes[(modes.indexOf(this._keyPricingMode()) + 1) % modes.length];
        config.setSetting(KEY_PRICING_SETTING, next);

        invalidateKeyCostCache();
        dropKeyCostCache();
        this._readinessMemo = null;
        this._render();
    }

    /**
     * The chip that cycles the key pricing mode.
     *
     * Built to look and behave like the run-count chip beside it — same box,
     * same click-to-cycle — because a third control style in one heading is a
     * thing to learn rather than a thing to use.
     *
     * What it must not be is a chip that looks local and is global. The gear
     * marks it as a settings control, the label names the mode in the Settings
     * page's own words, and the tooltip states outright which setting is being
     * written and what else moves when it does.
     *
     * @returns {HTMLElement}
     */
    _keyPricingChip() {
        // Nothing to buy means keys are always costed by crafting, whatever is stored
        const noMarket = cannotBuy();
        const mode = noMarket ? 'craft' : this._keyPricingMode();
        const chip = document.createElement('button');
        styleGameButton(chip, 'quiet', true);
        chip.textContent = `⚙ keys: ${KEY_PRICING_LABELS[mode] || mode}`;
        chip.title =
            `Key pricing: ${KEY_PRICING_LABELS[mode] || mode}. Click to cycle.\n\n` +
            'This is the global "Key pricing mode" setting, not a setting for this card — changing it here ' +
            'also changes your net worth, item tooltips, combat income and the dungeon ROI board.';
        if (noMarket) {
            chip.title = 'Keys are costed by crafting them: nothing is bought on the market.';
            chip.disabled = true;
            return chip;
        }
        chip.addEventListener('click', (event) => {
            event.stopPropagation();
            this._cycleKeyPricingMode();
        });
        return chip;
    }

    /**
     * The party's entry keys, as the game itself stated them.
     *
     * Every run the game posts a key-count message to party chat naming each
     * member and the keys they have left, and the dungeon tracker parses it.
     * Read through the bridge because the tracker is a websocket-fed singleton
     * in the combat bundle: this bundle's own copy would have heard nothing.
     *
     * Guarded on the dungeon, because a tracked run of a *different* dungeon
     * would hand this card counts of the wrong key.
     *
     * @param {string} actionHrid - The dungeon the card is about
     * @returns {Object} Name to key count; empty when no message has arrived
     */
    _partyKeyCounts(actionHrid) {
        return partyKeyCounts(actionHrid);
    }

    /**
     * The names the running battle knows, for a party chat has not named yet.
     *
     * Guarded on the dungeon for the same reason the key counts are: the
     * collector keeps the last battle it saw, and last night's party is not
     * this one. A snapshot with no action recorded is not trusted to be this
     * dungeon's either.
     *
     * @param {string} actionHrid - The dungeon the card is about
     * @returns {Array<string>}
     */
    _battleNames(actionHrid) {
        try {
            const data = combatStatsDataCollector.getLatestData?.();
            if (data?.actionHrid !== actionHrid) return [];
            return (data.players || []).map((player) => player?.name).filter(Boolean);
        } catch {
            return [];
        }
    }

    /**
     * Which dungeon this character is about to run, and who with.
     *
     * The live action queue is preferred over `partyInfo` because `partyInfo`
     * is an `init_character_data` snapshot until a `party_updated` message replaces
     * it — before that it says what the party was set to when the page loaded,
     * not what the leader picked since. The queue is kept current but only speaks for you, so the party
     * block is the fallback and is marked as such.
     *
     * The roster is not the slot map alone: `partySlotMap` is `{}` for the
     * whole of a battle, so mid-run the card had a party it could not name. The
     * key-count message names everyone and states their keys together, so it
     * leads; the battle payload names them without keys and follows, for the
     * window before the first key-count message of the run arrives.
     *
     * @returns {Object|null} Null when this is not a dungeon
     */
    _dungeonContext() {
        const characterData = dataManager.characterData;
        if (!characterData) return null;

        const slots = characterData.partyInfo?.partySlotMap || null;
        const slotMembers = slots ? Object.values(slots).filter(Boolean) : [];

        // The next combat action in execution order, running or queued — "about
        // to run" includes a dungeon queued behind a craft, so this is not
        // runningCombatAction. The queue is kept in ordinal order, so the first
        // match is the soonest.
        const live = (dataManager.getCurrentActions?.() || []).find(
            (action) => action.actionHrid?.startsWith('/actions/combat/') && !action.isDone
        );

        let actionHrid = live?.actionHrid || null;
        let tier = Number(live?.difficultyTier) || 0;
        let stale = false;

        if (!actionHrid && characterData.partyInfo?.party?.actionHrid) {
            actionHrid = characterData.partyInfo.party.actionHrid;
            tier = Number(characterData.partyInfo.party.difficultyTier) || 0;
            // Login's copy is a snapshot; a party_updated message keeps the block live.
            stale = dataManager.partyInfoSource !== 'party';
        }
        if (!actionHrid) return null;

        const detail = dataManager.getActionDetails?.(actionHrid);
        if (detail?.combatZoneInfo?.isDungeon !== true) return null;

        const keyCounts = this._partyKeyCounts(actionHrid);
        const roster = mergePartyRoster(slotMembers, [...Object.keys(keyCounts), ...this._battleNames(actionHrid)]);

        // Everyone who shares the chests. A slot map with ids in it is the party as it stands; the game empties it
        // during a run, when the names the run itself gave are what is left.
        const disbanded = characterData.partyInfo?.party?.status === 'disbanded';
        const filled = disbanded ? 0 : slotMembers.filter((m) => m.characterID || m.characterName).length;
        const partySize = filled || roster.filter((m) => m.characterName).length || 1;

        return {
            partySize,
            actionHrid,
            tier,
            stale,
            roster,
            keyCounts,
            name: detail.name || actionHrid.split('/').pop(),
            characterId: characterData.character?.id ?? null,
            selfName: characterData.character?.name || 'You',
            // The name the game gave, never the 'You' placeholder: it is an
            // identity test in `isSelfMember`, and matching a member called
            // 'You' would hand them your equipment and your key pile.
            selfRealName: characterData.character?.name || null,
        };
    }

    /**
     * Whether a roster entry is the logged-in character.
     *
     * Not an id comparison alone, for two reasons the roster makes routine.
     * `partySlotMap` empties for the whole of a battle, so mid-run every entry
     * comes from `mergePartyRoster`'s name-only fallback with a null
     * `characterID` — including your own — and an id test says none of them is
     * you. And where the character block carries no id, `null === null` says
     * *all* of them are you, which puts your gear and your key count on every
     * line in the party.
     *
     * So ids decide it only when there is an id on both sides; otherwise the
     * name does, against the name the game stated rather than the placeholder.
     *
     * @param {Object} member - A roster entry from `mergePartyRoster`
     * @param {Object} context - From `_dungeonContext`
     * @returns {boolean}
     */
    _isSelfMember(member, context) {
        if (member?.characterID != null && context?.characterId != null) {
            return member.characterID === context.characterId;
        }
        return Boolean(context?.selfRealName) && member?.characterName === context.selfRealName;
    }

    /**
     * A character's combat level from a skills array, or null.
     *
     * @param {Array<Object>|null} skills - `[{skillHrid, level}]`
     * @returns {number|null}
     */
    _combatLevelOf(skills) {
        if (!Array.isArray(skills) || !skills.length) return null;
        const levels = {};
        for (const skill of skills) {
            const name = skill?.skillHrid?.split('/').pop();
            if (name) levels[name] = skill.level || 1;
        }
        const level = combatLevel(levels)?.level;
        return Number.isFinite(level) && level > 0 ? level : null;
    }

    /**
     * The gear and aura lint, from the only pre-run sources that exist.
     *
     * Your own kit is live. Everyone else's is a profile you opened in game at
     * some point, which the live DPS panel deliberately refuses to use because
     * mid-battle it has something fresher. Before the run there is nothing
     * fresher, so a stale profile is the choice between a dated answer and no
     * answer — taken here, and labelled.
     *
     * @param {Object} context - From `_dungeonContext`
     * @returns {{warnings: Array<string>, checked: Array<string>, uncheckable: Array<string>}}
     */
    _readinessLint(context) {
        const clientData = dataManager.getInitClientData?.() || {};
        const itemDetailMap = clientData.itemDetailMap || {};
        const playerDTOs = [];
        const playerInfo = [];
        const checked = [];
        const uncheckable = [];

        context.roster.forEach((member, index) => {
            const hrid = `player${index + 1}`;
            const isSelf = this._isSelfMember(member, context);
            const name = isSelf ? context.selfName : member.characterName || `Player ${index + 1}`;
            const equipment = {};
            const abilities = [];

            const wear = (itemHrid, enhancementLevel) => {
                const type = itemDetailMap[itemHrid]?.equipmentDetail?.type;
                if (type) equipment[type] = { hrid: itemHrid, enhancementLevel: enhancementLevel || 0 };
            };

            if (isSelf) {
                for (const item of dataManager.getEquipment?.()?.values?.() || []) {
                    wear(item?.itemHrid, item?.enhancementLevel);
                }
                for (const ability of dataManager.getEquippedAbilities?.() || []) {
                    if (ability?.abilityHrid) abilities.push({ hrid: ability.abilityHrid, level: ability.level || 1 });
                }
            } else {
                // A null id matches a stored profile that also lacks one, which
                // would dress a stranger in somebody else's gear
                const profile =
                    member.characterID != null
                        ? (this._profiles || []).find((entry) => entry?.characterID === member.characterID)
                        : null;
                if (!profile) {
                    uncheckable.push(name);
                    return;
                }
                for (const item of Object.values(profile.profile?.wearableItemMap || {})) {
                    wear(item?.itemHrid, item?.enhancementLevel);
                }
                for (const ability of profile.profile?.equippedAbilities || []) {
                    if (ability?.abilityHrid) abilities.push({ hrid: ability.abilityHrid, level: ability.level || 1 });
                }
            }

            checked.push(name);
            playerDTOs.push({ hrid, equipment, abilities });
            playerInfo.push({ hrid, name });
        });

        return { warnings: partyLintWarnings(playerDTOs, playerInfo, clientData), checked, uncheckable };
    }

    /**
     * The readiness model: everything the card draws, decided in one place.
     *
     * @param {Array<Object>} players - From `_players`, for the measured supplies
     * @returns {Object|null} Null when this is not a dungeon
     */
    _readinessModel(players) {
        const context = this._dungeonContext();
        if (!context) {
            this._readinessMemo = null;
            return null;
        }

        // The panel redraws every five seconds and the expensive half of this
        // card — walking every member's equipment through the item map and
        // re-running the party lint — usually produces the same answer, so the
        // model is kept until something it actually reads changes. "Something
        // it reads" is not a set of lengths: the key pile moves when you buy
        // keys, the burn forecasts are rebuilt from the collector on every
        // refresh, and a same-size roster swap is a different party. The
        // signature therefore names identities and the two live numbers, not
        // counts.
        const keyHrid = dungeonEntryKey(context.actionHrid, dataManager.getActionDetails?.(context.actionHrid));
        const keysHeld = keyHrid ? heldInInventory(dataManager.getInventory?.(), keyHrid) : 0;
        // Priced before the signature is built rather than after it is matched:
        // a key that reprices changes what the card says, so the costing has to
        // be part of what the memo is a function of. `_keyCost` is a cache hit
        // on almost every redraw, so this is a map lookup, not a recipe walk.
        const keyCost = this._keyCost(keyHrid);
        const chest = keyHrid ? this._chestKeyStatus(context, keyHrid) : null;

        const { keysPerRun, quantityRead } = this._entryKeysPerRun(context.partySize);

        const signature = [
            keysPerRun,
            quantityRead ? 1 : 0,
            context.actionHrid,
            context.tier,
            context.stale ? 1 : 0,
            context.characterId,
            context.roster.map((member) => member?.characterID ?? member?.characterName ?? '?').join(','),
            this.dungeonRuns,
            (this._profiles || []).map((entry) => entry?.characterID ?? '?').join(','),
            // What the member rows are a function of: who was measured, and how
            // long their soonest-empty slot has left, rounded to a minute so a
            // rate that wobbles in the last decimal does not rebuild the card.
            // Keys are left out as the rows leave them out, or a key running out
            // first would hide every change to the food behind it
            (players || [])
                .map((player) => `${player?.name}=${burnStamp(this._supplyForecasts(player?.forecasts, keyHrid))}`)
                .sort()
                .join(','),
            // Your own gear, abilities and level are read live by the lint and your row
            this._selfKitStamp(),
            keysHeld,
            chest ? `${chest.held}/${chest.ratio === null ? '-' : chest.ratio.toFixed(3)}` : '',
            `${keyCost?.pricingMode ?? '?'}:${keyCost?.basis ?? '?'}:` +
                `${keyCost?.buyPrice ?? '?'}:${keyCost?.craftCost ?? '?'}`,
            Object.entries(context.keyCounts)
                .map(([who, count]) => `${who}=${count}`)
                .sort()
                .join(','),
        ].join('|');
        if (this._readinessMemo?.signature === signature) return this._readinessMemo.model;

        const runLength = typicalRunSeconds(this._dungeonHistory, { dungeonName: context.name, tier: context.tier });
        const measured = new Map((players || []).map((player) => [player.name, player]));

        // The key row never uses the measured pile: `_keyForecast`'s rate is
        // derived from chests dropped this session, and before the run there is
        // no session. Keys per clear come from the party's share of the chests instead.
        const keyName = (keyHrid && dataManager.getItemDetails?.(keyHrid)?.name) || '';
        const keys = keyReadiness({
            itemHrid: keyHrid,
            itemName: keyName,
            held: keysHeld,
            runsPlanned: this.dungeonRuns,
            keysPerRun,
        });

        const roster = context.roster.length
            ? context.roster
            : [{ characterID: context.characterId, characterName: context.selfName }];

        const members = roster.map((member) => {
            const isSelf = this._isSelfMember(member, context);
            const name = isSelf ? context.selfName : member.characterName || 'Unknown player';
            const seen = measured.get(name);

            let level = null;
            if (isSelf) level = this._combatLevelOf(dataManager.getSkills?.());
            else {
                const profile =
                    member.characterID != null
                        ? (this._profiles || []).find((entry) => entry?.characterID === member.characterID)
                        : null;
                level = this._combatLevelOf(profile?.profile?.characterSkills);
            }

            // Your own pile is in the inventory and exact; everyone else's is
            // whatever the party's key-count message last stated for them
            const stated = Number(context.keyCounts?.[name]);
            const heldKeys = isSelf ? keysHeld : Number.isFinite(stated) ? stated : null;

            return memberReadiness({
                name,
                isSelf,
                combatLevel: level,
                forecasts: this._supplyForecasts(seen?.forecasts, keyHrid),
                runSeconds: runLength?.seconds ?? null,
                measuredFrom: seen ? 'last measured battle' : null,
                keysHeld: keyHrid ? heldKeys : null,
                keyName: keyName || 'entry keys',
                keysFrom: isSelf ? 'your inventory' : 'the party key-count message',
                keysPerRun,
            });
        });

        const lint = this._readinessLint(context);
        const scopeParts = [];
        if (lint.checked.length) scopeParts.push(`Gear and auras checked for ${lint.checked.join(', ')}`);
        if (lint.uncheckable.length) {
            scopeParts.push(`not for ${lint.uncheckable.join(', ')} — open their profile in game once and it can be`);
        }

        const model = buildReadiness({
            dungeon: { actionHrid: context.actionHrid, name: context.name, tier: context.tier },
            runsPlanned: this.dungeonRuns,
            keys,
            keysPerRun,
            keyCost,
            members,
            lint: lint.warnings,
            lintScope: scopeParts.length ? `${scopeParts.join('; ')}.` : '',
            runLength,
        });

        // The chests the plan earns against the chest keys held. Nothing here is a member row: no
        // message states anyone else's chest keys.
        model.chestKeys = null;
        if (chest) {
            const runs = model.runsPlanned;
            // Every regular and refinement chest takes a chest key, and a small party is paid more chests
            const expectedChests = Math.ceil(runs * keysPerRun * (chest.ratio ?? 1) - 1e-9);
            model.chestKeys = {
                itemName: chest.itemName,
                held: chest.held,
                runs,
                expectedChests,
                short: Math.max(0, expectedChests - chest.held),
                measured: chest.ratio !== null,
            };
        }

        if (!quantityRead) {
            model.footnotes.unshift(
                'No battle read yet, so only the community drop quantity buff is counted in the keys a clear spends: ' +
                    'with a drop quantity bonus of your own, your keys may cover fewer runs than shown.'
            );
        } else if (model.members.length > 1) {
            model.footnotes.push('The keys a clear spends are worked out with your drop quantity bonus for everyone.');
        }

        if (context.stale) {
            model.footnotes.unshift(
                'The dungeon and tier come from the party block the game sent at login — no party update has arrived since, ' +
                    'so it may not be what the leader has selected now.'
            );
        }

        this._readinessMemo = { signature, model };
        return model;
    }

    /**
     * Entry keys one clear spends: one per regular chest, five shares split between the party, with your drop
     * quantity on top (read from the last battle; none read counts no bonus, and the card says so). The same
     * figure is applied to every member, as the measured key rate is.
     *
     * @param {number} partySize - How many split the chests
     * @returns {{keysPerRun: number, quantityRead: boolean}}
     */
    _entryKeysPerRun(partySize) {
        const id = dataManager.getCurrentCharacterId?.();
        const fought = dataManager.battleData?.players?.find((player) => player?.character?.id === id);
        let quantity = Number(fought?.combatDetails?.combatStats?.combatDropQuantity);
        if (!Number.isFinite(quantity)) {
            const own = combatStatsDataCollector.getLatestData?.()?.players?.find((player) => player?.isCurrentPlayer);
            quantity = Number(own?.combatStats?.combatDropQuantity);
        }
        const quantityRead = Number.isFinite(quantity);
        // Before any battle: the community buff is readable at the door and every member has it
        const dropQuantity = quantityRead ? quantity : this._communityDropQuantity();
        const keysPerRun = chestsPerCompletion({ partySize, dropQuantity });
        return { keysPerRun, quantityRead };
    }

    /**
     * The combat drop quantity the server's community buff gives everyone now.
     * @returns {number} 0 when the buff is off or the game data is not loaded
     */
    _communityDropQuantity() {
        const hrid = '/community_buff_types/combat_drop_quantity';
        const level = Number(dataManager.getCommunityBuffLevel?.(hrid)) || 0;
        const buff = dataManager.getInitClientData?.()?.communityBuffTypeDetailMap?.[hrid]?.buff;
        if (!(level > 0) || !buff) return 0;
        return (Number(buff.flatBoost) || 0) + (Number(buff.flatBoostLevelBonus) || 0) * (level - 1);
    }

    /**
     * A member's food and drinks: the forecasts the readiness card rates them by.
     *
     * Entry keys have their own inventory coverage on the card. Their measured chest rate is
     * only used for the consumables table and must not make known food unread. No key row is a supply here: this
     * dungeon's keys are the card's own key line, and a row for another dungeon's key (the last battle was fought
     * there) spends nothing in this one.
     *
     * @param {Array<Object>|null|undefined} forecasts - A measured member's rows
     * @param {string|null} keyHrid - This dungeon's entry key
     * @returns {Array<Object>|null}
     */
    _supplyForecasts(forecasts, keyHrid) {
        return forecasts?.filter((entry) => entry.itemHrid !== keyHrid && !entry.isKey) || null;
    }

    /**
     * Your equipment, abilities and combat level as one string, for the readiness memo.
     * @returns {string}
     */
    _selfKitStamp() {
        const gear = [...(dataManager.getEquipment?.()?.values?.() || [])].map(
            (item) => `${item?.itemHrid}+${item?.enhancementLevel || 0}`
        );
        const abilities = (dataManager.getEquippedAbilities?.() || []).map(
            (ability) => `${ability?.abilityHrid}@${ability?.level || 1}`
        );
        return `${gear.sort().join(',')}/${abilities.sort().join(',')}/${this._combatLevelOf(dataManager.getSkills?.())}`;
    }

    /**
     * The readiness card.
     *
     * Deliberately three-state throughout: every member line says known,
     * unknown-with-a-reason, or nothing. A card that rendered an unreadable
     * member as blank would be indistinguishable from one that read them and
     * found them stocked, which is the one way this feature could do harm.
     *
     * @param {Array<Object>} players - From `_players`
     * @returns {HTMLElement|null}
     */
    _readinessSection(players) {
        const model = this._readinessModel(players);
        if (!model) return null;

        const section = document.createElement('div');
        section.style.marginBottom = '12px';

        const heading = document.createElement('div');
        Object.assign(heading.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            borderBottom: `1px solid ${COLORS.border}`,
            paddingBottom: '3px',
            marginBottom: '5px',
        });

        const name = document.createElement('span');
        name.textContent = `${model.dungeon.name}${model.dungeon.tier ? ` · T${model.dungeon.tier}` : ''} readiness`;
        name.style.fontWeight = 'bold';
        name.style.color = COLORS.accent;

        const runsBtn = document.createElement('button');
        styleGameButton(runsBtn, 'quiet', true);
        runsBtn.textContent = `${formatWithSeparator(model.runsPlanned)} run${model.runsPlanned === 1 ? '' : 's'}`;
        runsBtn.title = 'How many runs to check against. Click to cycle the presets.';
        runsBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this._cycleDungeonRuns();
        });

        // Typing is offered next to the cycle rather than instead of it: the
        // presets reach an order of magnitude in a click, and no list of ten
        // covers a plan that runs from four keys to a few thousand runs of food
        const editBtn = document.createElement('span');
        editBtn.textContent = '✎';
        editBtn.title = `Type an exact number of runs (1 to ${formatWithSeparator(MAX_RUNS_PLANNED)})`;
        editBtn.style.cssText = `cursor:pointer; font-size:11px; line-height:1; color:${COLORS.accent};`;
        editBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this._editDungeonRuns(heading);
        });

        // Only in this heading: the setting is global, but the reason to reach
        // for it is in front of you here, and nowhere else in this panel is
        // a key being priced.
        heading.append(name, runsBtn, editBtn, this._keyPricingChip());
        const chestChip = this._chestKeyCraftChip();
        if (chestChip) heading.appendChild(chestChip);
        section.appendChild(heading);

        if (model.keys) {
            const short = model.keys.shortfall;
            const plan = model.keyPlan;
            // The shortfall used to say "to buy" unconditionally, which quietly
            // recommended the more expensive route whenever the recipe was
            // cheaper than the thin key market. With no costing at all it still
            // says "to buy": that is the route the reader can always take, and
            // naming a craft nothing has priced would be the worse guess.
            const route = plan?.cheaper === 'craft' ? 'to craft' : 'to buy';
            const perClear = this._keysPerClearText(model.keysPerRun);
            const about = this._aboutRuns(model.keysPerRun);
            // What is missing, in the figure the rest of the script uses for a
            // shortfall: the count to go and buy, not the count to end up
            // holding. Only for you — a party member's shortfall is stated on
            // their own line, but it is not a number anyone else can act on,
            // and a "to buy" against someone else's inventory would read as a
            // job for the player that is not theirs to do.
            section.appendChild(
                this._readinessLine(
                    model.keys.itemName,
                    short > 0
                        ? `${formatWithSeparator(model.keys.held)} held · covers ${about}${formatWithSeparator(model.keys.runsCovered)} · ${formatWithSeparator(short)} ${route}`
                        : // With keys to spare the plan is covered outright; "about" stays for a pile with no run over
                          `${formatWithSeparator(model.keys.held)} held · covers ${model.keys.runsCovered > model.keys.runsPlanned ? '' : about}${formatWithSeparator(model.keys.runsPlanned)}`,
                    short > 0 ? ROW_COLORS.bad : ROW_COLORS.good,
                    short > 0
                        ? `${perClear} Counted from your inventory: ${formatWithSeparator(short)} more ` +
                              `to buy or craft for ${formatWithSeparator(model.keys.runsPlanned)} runs.`
                        : `${perClear} Counted from your inventory.`
                )
            );
            const routeNote = this._keyRouteNote(plan);
            if (routeNote) section.appendChild(routeNote);
            const chest = this._chestKeyLine(model);
            if (chest) section.appendChild(chest);
        }

        const copyHead = this._keyCopyHead(model);
        if (copyHead) section.appendChild(copyHead);

        // One row per member: what they hold, how many runs that and their food cover, and how many
        // keys short of the plan they are. The three states stay apart on the face of it — unknown
        // with a reason, keys without food, both — and a member's key count is never made up.
        const shortByName = new Map((model.keyShortfalls || []).map((row) => [row.name, row]));
        for (const member of model.members) {
            const label = member.isSelf ? `${member.name} (you)` : member.name;
            const limit = memberLimit(member);
            const shortRow = shortByName.get(member.name) || null;
            const shortKeys = shortRow && shortRow.short > 0 ? shortRow.short : 0;
            const shortSegment = shortKeys
                ? { text: `short ${formatWithSeparator(shortKeys)}`, color: ROW_COLORS.bad }
                : null;

            if (!limit.source) {
                section.appendChild(
                    this._memberLine(
                        label,
                        [{ text: `unknown — ${member.unknown}`, color: COLORS.textDim }],
                        member.isSelf
                            ? `Your food and drinks do not have a complete rate estimate: ${member.unknown}.`
                            : `Food and drinks travel in the battle payload, which only arrives once the run has started: ${member.unknown}.`
                    )
                );
                continue;
            }

            const held = { text: `${formatWithSeparator(member.keysHeld)} keys`, color: COLORS.text };
            const short = limit.runs !== null && limit.runs < model.runsPlanned;

            // Keys without food is half a reading, and must not go green: the
            // number is exact, but it is a ceiling on their runs, not their
            // stopping point. Their food could take the party down first.
            if (member.unknown) {
                section.appendChild(
                    this._memberLine(
                        label,
                        [
                            held,
                            {
                                text: `${this._aboutRuns(model.keysPerRun)}${formatWithSeparator(member.keyRunsCovered)} run${member.keyRunsCovered === 1 ? '' : 's'}`,
                                color: short ? ROW_COLORS.bad : COLORS.textDim,
                            },
                            { text: 'food unknown', color: COLORS.textDim },
                            shortSegment,
                        ],
                        `Keys stated by ${member.keysFrom}. ${this._keysPerClearText(model.keysPerRun)} They cover ` +
                            `${this._aboutRuns(model.keysPerRun)}${formatWithSeparator(member.keyRunsCovered)} ` +
                            `runs. Food and drinks are incomplete: ${member.unknown}.`
                    )
                );
                continue;
            }

            const runs =
                limit.runs === null
                    ? shortDuration(limit.secondsLeft)
                    : `${limit.source === 'keys' ? this._aboutRuns(model.keysPerRun) : ''}` +
                      `${formatWithSeparator(limit.runs)} run${limit.runs === 1 ? '' : 's'}`;
            section.appendChild(
                this._memberLine(
                    label,
                    [
                        member.keysHeld === null ? { text: 'keys unknown', color: COLORS.textDim } : held,
                        { text: runs, color: short || shortKeys ? ROW_COLORS.bad : ROW_COLORS.good },
                        // The key's own name is the held figure's unit now; only food is worth naming
                        limit.source === 'keys' ? null : { text: limit.label, color: COLORS.text },
                        shortSegment,
                    ],
                    limit.source === 'keys'
                        ? `Their keys run out before their food does — stated by ${member.keysFrom}.`
                        : `Measured from the ${member.measuredFrom}, converted with your recorded run length.`
                )
            );
        }

        if (model.stopsFirst) {
            const first = model.stopsFirst;
            const when =
                first.runsCovered === null
                    ? shortDuration(first.secondsLeft)
                    : `${first.source === 'keys' ? this._aboutRuns(model.keysPerRun) : ''}` +
                      `${formatWithSeparator(first.runsCovered)} run${first.runsCovered === 1 ? '' : 's'}`;
            // The sample size is on the face of it, not only in the tooltip:
            // "you stop first" out of one readable member is a much weaker
            // claim than out of five, and it must look it. A member counted
            // only by their keys is called out separately rather than folded
            // into "read", because their food is still the open question.
            const scope = [];
            if (first.known < first.total) scope.push(`${first.known} of ${first.total} read`);
            if (first.partial) scope.push(`keys only for ${first.partial}`);
            section.appendChild(
                this._readinessLine(
                    'Stops first',
                    `${first.name} in ${when}${scope.length ? ` (${scope.join(', ')})` : ''}`,
                    COLORS.text,
                    `Out of ${first.known} of ${first.total} member${first.total === 1 ? '' : 's'} whose food could ` +
                        `be read${first.partial ? `, and ${first.partial} whose keys were counted but whose food was not` : ''}.`
                )
            );
        }

        for (const warning of model.levelGap.warnings) {
            section.appendChild(
                this._readinessNote(
                    `⚠ ${warning.name} is level-gapped — ${Math.round(-warning.debuff * 100)}% off their monster drops`,
                    '#e8c66c'
                )
            );
        }
        for (const warning of model.lint) section.appendChild(this._readinessNote(`⚠ ${warning}`, '#e8c66c'));
        for (const note of model.footnotes) section.appendChild(this._readinessNote(note, COLORS.textDim));

        return section;
    }

    /**
     * The chest key this dungeon opens its chests with, what is held, and how many chests a run earns.
     *
     * The chests per run are measured from this session's loot when a regular chest has dropped:
     * regular and refinement chests both take a chest key, so the ratio of all chests to regular ones
     * is the chests a clear earns for each regular one. Without a measurement it counts the regular chests
     * alone, which is the floor.
     *
     * @param {Object} context - From `_dungeonContext`
     * @param {string} keyHrid - The dungeon's entry key
     * @returns {{itemHrid: string, itemName: string, held: number, ratio: number|null}|null}
     */
    _chestKeyStatus(context, keyHrid) {
        const itemHrid = chestKeyForEntryKey(keyHrid);
        if (!itemHrid) return null;

        let ratio = null;
        try {
            const data = combatStatsDataCollector.getLatestData?.();
            if (data?.actionHrid === context.actionHrid) {
                const self = (data.players || []).find((player) => player?.isCurrentPlayer);
                let regular = 0;
                let chests = 0;
                for (const loot of Object.values(self?.loot || {})) {
                    const count = Number(loot?.count);
                    if (!(count >= 0)) continue;
                    if (DUNGEON_CHEST_ENTRY_KEYS[loot.itemHrid] === keyHrid) regular += count;
                    if (DUNGEON_CHEST_CHEST_KEYS[loot.itemHrid] === itemHrid) chests += count;
                }
                if (regular > 0) ratio = chests / regular;
            }
        } catch {
            ratio = null;
        }

        return {
            itemHrid,
            itemName: dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop().replace(/_/g, ' '),
            held: heldInInventory(dataManager.getInventory?.(), itemHrid),
            ratio,
        };
    }

    /**
     * @param {number} perRun - Entry keys one clear spends
     * @returns {string} The sentence that says so
     */
    _keysPerClearText(perRun) {
        const shown = Math.round(perRun * 10) / 10;
        const spread = this._aboutRuns(perRun)
            ? ' A share that is not whole is paid as whole chests by chance, so runs covered are an average.'
            : '';
        return `A clear spends one entry key per chest it pays, about ${formatWithSeparator(shown)} a clear here.${spread}`;
    }

    /**
     * A share that is not whole is paid as whole chests by chance, so a run count made from it is an average.
     * @param {number} perRun - Entry keys one clear spends on average
     * @returns {string} 'about ' before such a count, '' when every clear spends the same
     */
    _aboutRuns(perRun) {
        return Math.abs(perRun - Math.round(perRun)) > 1e-9 ? 'about ' : '';
    }

    /**
     * The chest-key line of the readiness card: chests the plan earns, keys held, keys short.
     * @param {Object} model - From `_readinessModel`
     * @returns {HTMLElement|null}
     */
    _chestKeyLine(model) {
        const chest = model?.chestKeys;
        if (!chest) return null;

        const plural = (n, word) => `${formatWithSeparator(n)} ${word}${n === 1 ? '' : 's'}`;
        const verdict = chest.short > 0 ? `${formatWithSeparator(chest.short)} short` : 'enough';
        return this._readinessLine(
            chest.itemName,
            `${plural(chest.runs, 'run')} earn ~${plural(chest.expectedChests, 'chest')} · you hold ` +
                `${plural(chest.held, 'chest key')} · ${verdict}`,
            chest.short > 0 ? ROW_COLORS.bad : ROW_COLORS.good,
            (chest.measured
                ? "Chests per run measured from this session's drops (regular and refinement chests both take a chest key)."
                : 'No chest has dropped yet this session, so this counts regular chests only — refinement chests would add more.') +
                '\nRunning out of chest keys does not stop a run; it leaves chests unopened.'
        );
    }

    /**
     * The chip that says whether the craft route's materials list also covers the chest keys.
     * Only on the craft basis: with a market basis there is no materials list to widen.
     * @returns {HTMLElement|null}
     */
    _chestKeyCraftChip() {
        if (resolveKeyPricing().basis !== 'craft') return null;

        const chip = document.createElement('button');
        styleGameButton(chip, 'quiet', true);
        chip.textContent = `⚙ chest keys: ${this._craftChestKeys ? 'in' : 'not in'} materials`;
        chip.title =
            "Whether the materials list for crafting missing keys also includes the chest keys' materials. " +
            'Click to switch.';
        chip.addEventListener('click', (event) => {
            event.stopPropagation();
            this._craftChestKeys = !this._craftChestKeys;
            storage.set('consumablesCraftChestKeys', this._craftChestKeys, 'settings').catch(() => {});
            this._render();
        });
        return chip;
    }

    /**
     * Open the marketplace on the materials for crafting the keys a row is short of.
     *
     * The bill is built by the Missing Materials feature (Artisan applied per craft, materials held
     * netted off) so this panel does not keep its own copy of that arithmetic. When that feature is not
     * available the keys are bought instead, which is always possible.
     *
     * @param {Array<Object>} rows - Key forecasts on the craft route
     * @param {Array<Object>} [shortfall] - The rest of a Buy all: items to buy, which join the same list
     *   (as one trip: a second bill would replace the first)
     * @returns {Promise<void>}
     */
    async _openKeyMaterials(rows, shortfall = []) {
        const crafts = [];
        // A key its open buy order covers needs no crafts now, but the bill keeps it: if that order is
        // cancelled the recount then finds crafts to make and adds their material tabs
        const covered = [];
        for (const row of rows || []) {
            const need = refillFor(row, this.target.seconds);
            if (!row.craftActionHrid) continue;
            // Only the part of the open orders the count was netted by is credited: an order bigger than the
            // target must not bring back more keys than the target needs when it is cancelled
            const gross = refillFor({ ...row, onOrder: 0 }, this.target.seconds).count || 0;
            const credited = Math.max(0, gross - (need.count || 0));
            if (!need.count && !(credited > 0)) continue;
            const output = (dataManager.getActionDetails?.(row.craftActionHrid)?.outputItems || []).find(
                (item) => item?.itemHrid === row.itemHrid
            );
            const perCraft = Math.max(1, Number(output?.count) || 1);
            (need.count ? crafts : covered).push({
                actionHrid: row.craftActionHrid,
                numActions: Math.ceil(need.count / perCraft),
                // The bill re-derives the crafts from the key's live stock and the buy orders it was netted by
                keyHrid: row.itemHrid,
                perCraft,
                count: need.count,
                onOrder: credited,
            });
        }
        if (!crafts.length) return;
        // Never a bill of its own: only along with a craft that opens one
        crafts.push(...covered);

        try {
            const openBill = missingMaterialsButton()?.openCraftBill;
            if (typeof openBill !== 'function') {
                // The module is not loaded (the bridge has no opener). The setting that adds the button to
                // action panels does not matter here: the bridge works with it off.
                this._openShoppingList([
                    ...shortfall,
                    ...(rows || [])
                        .map((row) => ({
                            ...refillFor(row, this.target.seconds),
                            onOrder: row.onOrder || 0,
                            itemHrid: row.itemHrid,
                            name: row.name,
                            secondsLeft: row.secondsLeft,
                        }))
                        .filter((item) => item.count > 0),
                ]);
                return;
            }
            // The rest of a Buy all rides in the same bill, as lines whose required total is what is
            // held plus what is short, so the bill nets the stock once and keeps them live
            const direct = (shortfall || [])
                .filter((item) => item?.itemHrid && item.count > 0)
                .map((item) => ({
                    itemHrid: item.itemHrid,
                    // The bill subtracts the bag and the uncollected units (`materialsFromList`), so both
                    // go into the total or the unclaimed ones come off twice
                    count:
                        Math.floor(Number(item.held) || 0) +
                        ownBuyOrders(dataManager.getMarketListings?.(), item.itemHrid).unclaimed +
                        item.count,
                    // The orders the total was netted by: the bill credits them by order, so their own
                    // fills are not subtracted again when they land
                    ...(Number(item.onOrder) > 0 ? { onOrder: Math.floor(Number(item.onOrder)) } : {}),
                }));
            this.hide();
            await openBill(crafts, direct);
        } catch (error) {
            console.error('[ConsumablesPanel] Opening the key materials failed:', error);
        }
    }

    /**
     * The control that puts the key shortfall on the clipboard, worded for party chat.
     *
     * The member rows say who is short and by how much; this carries the same
     * lines to somebody else. Members at the count are not in the text — the
     * reader is looking for the exception — and a member nobody has heard a key
     * count for is listed as unknown rather than as zero, because asking somebody
     * for keys they already hold is the one way this could cost the party time.
     * Retyping five names off a panel into chat is where a readiness check stops
     * being used. The text is `formatKeyShortfalls` of the model's rows, exactly
     * as before the member rows absorbed the old list.
     *
     * @param {Object} model - From `_readinessModel`
     * @returns {HTMLElement|null} Null when there is nothing to copy
     */
    _keyCopyHead(model) {
        const rows = model?.keyShortfalls || [];
        if (!rows.length) return null;

        const head = document.createElement('div');
        Object.assign(head.style, { display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '0.9em' });

        const heading = document.createElement('span');
        heading.textContent = 'Party';
        heading.style.color = COLORS.textDim;
        heading.style.flex = '1';

        const copyBtn = document.createElement('span');
        copyBtn.textContent = '⧉';
        copyBtn.title = 'Copy these lines for party chat';
        copyBtn.style.cssText = `cursor:pointer; line-height:1; color:${COLORS.accent};`;
        copyBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this._copyKeyShortfalls(rows, copyBtn);
        });

        head.append(heading, copyBtn);
        return head;
    }

    /**
     * One member's row of the readiness card: their name, then several figures
     * each in its own color, so "short 23" can be red beside a green run count.
     *
     * @param {string} label - The member
     * @param {Array<{text: string, color: string}|null>} segments - Left to right; nulls are skipped
     * @param {string} [title] - What the figures are measured from
     * @returns {HTMLElement}
     */
    _memberLine(label, segments, title = '') {
        const line = this._readinessLine(label, '', COLORS.text, title);
        const right = line.lastChild;
        right.textContent = '';
        segments
            .filter((segment) => segment && segment.text)
            .forEach((segment, index) => {
                if (index) right.appendChild(document.createTextNode(' · '));
                const span = document.createElement('span');
                span.textContent = segment.text;
                span.style.color = segment.color;
                right.appendChild(span);
            });
        return line;
    }

    /**
     * Put the shortfall lines on the clipboard, saying whether they landed.
     *
     * @param {Array<Object>} rows - From `keyShortfalls`
     * @param {HTMLElement} button - The control clicked, for the acknowledgement
     * @returns {Promise<void>}
     */
    async _copyKeyShortfalls(rows, button) {
        const text = formatKeyShortfalls(rows);
        if (!text) return;

        try {
            await navigator.clipboard.writeText(text);
            this._flashCopy(button, '✓');
        } catch (error) {
            // A clipboard that refuses is not a reason to lose the lines
            console.error('[Consumables] Copying the key shortfall failed:', error);
            console.log(text);
            this._flashCopy(button, '⚠');
        }
    }

    /**
     * @param {HTMLElement} button - What was clicked
     * @param {string} mark - What it should say for a moment
     * @returns {void}
     */
    _flashCopy(button, mark) {
        const original = button.textContent;
        button.textContent = mark;
        setTimeout(() => {
            if (button.isConnected) button.textContent = original;
        }, 1200);
    }

    /**
     * Why the shortfall says buy or craft, with both totals.
     *
     * Both totals every time rather than only the winner's, because "96 to
     * craft" on its own is an instruction, and the reader is owed the number it
     * beat. The basis is on the face of the line for the same reason the own-use
     * tooltip puts it there: the two figures are only comparable because they
     * came off the same side of the book, and a reader who cannot see which side
     * has to assume.
     *
     * A route nobody could price is stated as unpriced, never as zero. A key
     * with no market and no priceable recipe gets the line that says so — the
     * one thing this must not do is imply a free craft and send somebody to a
     * bench that cannot be stocked.
     *
     * @param {Object|null} plan - From `keyShortfallCost`
     * @returns {HTMLElement|null} Null when there is no shortfall to explain
     */
    _keyRouteNote(plan) {
        if (!plan) return null;

        const gold = (value) => formatLargeNumber(Math.round(value));
        const basis = plan.priceBasis === 'bid' ? 'bid' : 'ask';

        if (plan.cheaper === null) {
            return this._readinessNote(
                `Neither route can be priced for the missing ${formatWithSeparator(plan.shortfall)}: no ${basis} on ` +
                    'the market, and the recipe has a material with no price. Nothing here is free — it is unknown.',
                COLORS.textDim
            );
        }

        const buy = plan.buyTotal === null ? `buy unpriced (no ${basis})` : `buy ${gold(plan.buyTotal)}`;
        const craft =
            plan.craftTotal === null
                ? 'craft unpriced (a material has no price)'
                : `craft ${plan.craftEstimated ? '~' : ''}${gold(plan.craftTotal)}`;
        const time = plan.craftSeconds ? `, about ${shortDuration(plan.craftSeconds)} at the bench` : '';
        const saved = plan.saves > 0 ? `, saving ${gold(plan.saves)}` : '';

        // On the craft basis the route was not chosen by the comparison, and
        // saying "cheaper to craft" over a craft that costs more than the
        // market would be the line arguing against the figure beside it.
        //
        // On a market basis (ask/bid/synced) the route is the market price,
        // full stop — `describeKeyCost` never substitutes a cheaper recipe
        // there. When the recipe would in fact have been cheaper, say so
        // without claiming the figure charged is the cheaper one.
        let verdict;
        if (plan.costBasis === 'craft' && plan.cheaper === 'craft') {
            verdict = 'costed as crafted, your key pricing mode';
        } else if (
            plan.cheaper === 'buy' &&
            plan.buyTotal !== null &&
            plan.craftTotal !== null &&
            plan.craftTotal < plan.buyTotal
        ) {
            verdict = `priced to buy at your key setting — crafting would save ${gold(plan.buyTotal - plan.craftTotal)}`;
        } else {
            verdict = `cheaper to ${plan.cheaper}`;
        }

        const estimatedNote = plan.craftEstimated
            ? " (~: a material is priced from the game's value map, not a live listing)"
            : '';
        return this._readinessNote(
            `${formatWithSeparator(plan.shortfall)} short: ${craft} vs ${buy}, both at ${basis} — ` +
                `${verdict}${saved}${time}${estimatedNote}.`,
            plan.saves > 0 ? COLORS.dataAccent : COLORS.textDim
        );
    }

    /**
     * One label/value line of the readiness card.
     * @param {string} label - Left side
     * @param {string} value - Right side
     * @param {string} color - The value's color
     * @param {string} [title] - What the figure is measured from
     * @returns {HTMLElement}
     */
    _readinessLine(label, value, color, title = '') {
        const line = document.createElement('div');
        line.style.cssText = 'display:flex; justify-content:space-between; gap:8px; margin-bottom:2px;';
        if (title) line.title = title;

        const left = document.createElement('span');
        left.textContent = label;
        left.style.color = COLORS.text;

        const right = document.createElement('span');
        right.textContent = value;
        right.style.color = color;

        line.append(left, right);
        return line;
    }

    /**
     * One footnote or warning under the readiness card.
     * @param {string} text - What it says
     * @param {string} color - Its color
     * @returns {HTMLElement}
     */
    _readinessNote(text, color) {
        const note = document.createElement('div');
        note.style.cssText = 'font-size:0.9em; margin-top:3px;';
        note.style.color = color;
        note.textContent = text;
        return note;
    }

    /**
     * Replace measured drink rates with the arithmetic ones.
     *
     * A drink is re-drunk the moment its buff expires, so its rate follows from
     * the buff's duration and the player's drink concentration and needs no
     * observing. Food is eaten on a health or mana trigger, which depends on
     * what is hitting you, so it is left measured — there is nothing to compute.
     *
     * The measured figure was also capped at a hardcoded 345.6 a day, the rate
     * at the maximum 20% concentration, so anyone below that was told their
     * drinks would run out sooner than they will.
     *
     * @param {Array<Object>} breakdown - From `calculatePlayerStats`
     * @param {Object} player - The collector's player entry, for its concentration
     * @returns {Array<Object>} The same entries, drinks re-rated
     */
    _exactRates(breakdown, player) {
        const concentration = player?.combatStats?.drinkConcentration || 0;

        return (breakdown || []).map((entry) => {
            const detail = dataManager.getItemDetails?.(entry?.itemHrid);
            const duration = detail?.consumableDetail?.buffs?.[0]?.duration;
            const perDay = drinkRatePerDay(duration, concentration);
            if (perDay === null) return entry;

            return { ...entry, consumptionRate: perDay / 86400, consumedPerDay: Math.ceil(perDay) };
        });
    }

    /**
     * Refresh the character's own held counts from the live inventory.
     *
     * The collector's counts come from battle snapshots, which the game sends
     * when a fight starts and when something is consumed - a purchase updates
     * neither, so a restock mid-run read as unchanged until the next fight
     * began. The inventory message lands the moment the purchase does, and it
     * is visible only for this character - which is why party members keep the
     * snapshot figure: theirs is the only count their battles state.
     *
     * @param {Array<Object>} breakdown - Entries as `_exactRates` left them
     * @param {Object} player - The collector's player entry
     * @returns {Array<Object>} The same entries, own counts read live
     */
    _liveCounts(breakdown, player) {
        return withLiveCounts(breakdown, player, dataManager.getInventory?.());
    }

    /**
     * How long a buy order for this item would sit, from the real book.
     *
     * The queue length estimator caches every order book the game has sent, so
     * the depth and the listing timestamps are already in hand for anything you
     * have opened. Reached through the global rather than imported, because it
     * lives in the market bundle and this panel does not — and because an item
     * whose book has never been seen must degrade to "no measurement" rather
     * than to an error.
     *
     * @param {string} itemHrid - The item
     * @param {number} count - How many the order would be for
     * @returns {number|null} Seconds, or null when no book has been seen
     */
    _fillSeconds(itemHrid, count) {
        try {
            const cached = queueLengthEstimator()?.orderBooksCache?.[itemHrid];
            // A buy order joins the bid side, so that is the queue it waits in
            const bids = (cached?.data || cached)?.orderBooks?.[0]?.bids;
            return estimateFillSeconds(bids, count);
        } catch (error) {
            console.error('[ConsumablesPanel] Reading the order book failed:', error);
            return null;
        }
    }

    /**
     * Send the whole restock to the marketplace as tabs.
     * @param {Array<Object>} shortfall - What to buy
     */
    _openShoppingList(shortfall) {
        try {
            // Out of the way first: it is a floating panel and the marketplace it
            // is sending you to opens underneath it. Recorded as closed, though:
            // `remember: false` left the panel filed as open forever, so every
            // later page load reopened it — hours or days after the shopping
            // trip it was meant to survive, which reads as the panel opening
            // itself at random. Reported from live use, 2026-09-18.
            this.hide();
            // Each line carries the open-order credit its count was netted by (`onOrder`, set where the
            // line is built from its forecast), so their fills are not counted as purchases again
            openShoppingList(shortfall);
        } catch (error) {
            console.error('[ConsumablesPanel] Building the shopping list failed:', error);
        }
    }

    /**
     * Send the shortfall to the marketplace, quantity already filled in — and,
     * when the setting says so, straight into the form the recommendation
     * points at, the way the Bulk Sell Assistant opens sell forms in reverse.
     *
     * Opening the form rather than buying: this is a decision about spending
     * coins, and a panel that spends them for you is a panel you have to
     * watch. Nothing is bought until the game's own confirm button is pressed;
     * the recommendation only decides which form is standing open when you
     * decide.
     *
     * @param {Object} entry - The forecast being topped up
     * @param {number} count - How many are missing
     * @param {Object|null} [strategy] - From `buyStrategy`, for which form to open
     * @param {Object|null} [step] - The walk step this open belongs to, if any
     */
    _buy(entry, count, strategy = null, step = null) {
        if (!count) return;
        try {
            // Recorded as closed — see `_openShoppingList` for why going
            // shopping must not leave the panel filed as open
            this.hide();
            this.autofill.setQuantity(count, { itemHrid: entry.itemHrid });
            navigateToMarketplace(entry.itemHrid);
            this._openRecommendedForm(strategy, entry.itemHrid, step);
        } catch (error) {
            console.error('[ConsumablesPanel] Opening the marketplace failed:', error);
        }
    }

    /**
     * Click the button the recommendation points at, once the item page is up.
     *
     * Late-bound through the market bundle's shortcuts (this panel lives in the
     * UI bundle), and best-effort throughout: if the setting is off, the
     * shortcuts are not loaded, or the button never appears, the result is
     * exactly the old behaviour — the item open in the marketplace with the
     * quantity parked, waiting for a hand.
     *
     * @param {Object|null} strategy - From `buyStrategy`
     * @param {string} [itemHrid] - The item, for naming it when the button never shows
     * @param {Object|null} [step] - The walk step waiting on this form; told when the form is up or
     *   never comes, so the walk's Buy button only appears for a form that is really standing open
     */
    _openRecommendedForm(strategy, itemHrid = '', step = null) {
        if (!strategy || !config.getSetting('market_consumableBuyOpenRecommended')) return;
        const shortcuts = window.Toolasha?.Market?.marketplaceShortcuts;
        if (!shortcuts) return;

        // The navigation itself takes a beat; the shortcuts' own click helpers
        // then poll for the button, so this only has to not fire too early
        setTimeout(async () => {
            // The walk was stopped, skipped or moved on during the beat: nothing to open
            if (step && this._buyStep !== step) return;
            // The shortcuts poll for their button for up to three seconds; a step skipped or cancelled in
            // that time, or a character change, must stop the search, or the abandoned step opens a form after the walk moved on
            const isCancelled = step ? () => this._buyStep !== step || step.characterId !== currentCharacterId() : null;
            const openListing = async () => {
                if (typeof shortcuts.clickListingButton !== 'function') throw new Error('No listing shortcut');
                await shortcuts.clickListingButton('+ New Buy Listing', 'Button_buy', 3000, isCancelled);
            };
            try {
                if (strategy.mode === 'instant') {
                    try {
                        await shortcuts.clickInstantActionButton?.('Buy', 3000, isCancelled);
                    } catch (error) {
                        if (error?.message === 'Cancelled') throw error;
                        // An empty book has no Buy Now to take: fall back to a buy order, as the
                        // marketplace shortcuts do. The step reads the form's kind from what opens
                        if (step && this._buyStep !== step) return;
                        await openListing();
                    }
                } else {
                    await openListing();
                }
            } catch (error) {
                // A cancelled search is the player moving on, not a failure
                if (error?.message === 'Cancelled') {
                    if (step) this._endBuyStep(step, '');
                    return;
                }
                // No matching button (an empty book's Buy Now has nothing to
                // take) — the marketplace is open and the quantity is parked,
                // which is still useful, but say so rather than doing nothing.
                // Not when the walk was cancelled or the character changed meanwhile
                if (step && (this._buyStep !== step || step.characterId !== currentCharacterId())) return;
                const name = dataManager.getItemDetails?.(itemHrid)?.name || 'this item';
                const form = strategy.mode === 'instant' ? 'Buy Now or a buy listing' : 'New Buy Listing';
                showToast(`Could not open ${form} for ${name} — the quantity is filled in, finish it by hand.`, {
                    kind: 'warn',
                });
                // No form, so no Buy button: the walk offers Next
                if (step) this._endBuyStep(step, '');
                return;
            }
            if (step) this._watchBuyStep(step);
        }, 400);
    }

    /**
     * The three buy-decision settings, read the same way everywhere.
     * @param {string} key - Setting key
     * @param {number} fallback - Used when unset or nonsense
     * @returns {number}
     */
    _buyNumber(key, fallback) {
        const raw = Number(config.getSettingValue(key, fallback));
        return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
    }

    /**
     * Walk the lab shortfall one item at a time — the Bulk Sell Assistant's
     * Next-flow in reverse. Each step opens one item's recommended buy form
     * (nothing is bought until the game's own confirm is pressed), and a
     * floating chip offers the next item whenever you are ready: one click,
     * one form.
     * @param {Array<{itemHrid: string, count: number}>} queue - Items still short
     */
    /**
     * Keep a section's shortfall available to the inline Buy-all walk control.
     *
     * Section-level Buy all links open missing items in marketplace tabs. This
     * queue feeds the separate recommended-form walk, offered inline while the
     * panel is open and through the floating control while the panel is hidden.
     *
     * Registered only when two or more rows are short: a single row's own link
     * already does the job.
     *
     * @param {string} label - Which section this is, for the walk source picker
     * @param {Array<{itemHrid: string, count: number, secondsLeft?: number}>} queue - Items short, in row order
     */
    _registerBuyQueue(label, queue) {
        if (!queue || queue.length < 2) return;
        this._buyQueues = this._buyQueues || [];
        this._buyQueues.push({ label, queue: queue.slice() });
    }

    /**
     * Start the Buy-all walk on a list another feature built (the alchemy queue walk's catalysts): the same
     * floating control and one recommended buy form per item, nothing bought until the game's confirm is pressed.
     * @param {Array<{itemHrid: string, count: number}>} items
     * @param {{owner?: string}} [options] - Who starts it, for {@link dropBuyWalk}
     * @returns {boolean} Whether a walk started
     */
    startBuyWalk(items, { owner } = {}) {
        const queue = (Array.isArray(items) ? items : [])
            .filter((item) => item?.itemHrid && Number(item.count) > 0)
            .map((item) => ({
                itemHrid: item.itemHrid,
                count: Math.ceil(Number(item.count)),
                ...(owner ? { owner } : {}),
            }));
        if (!queue.length) return false;
        this._startBuyAll(queue);
        return true;
    }

    /**
     * Stop offering what {@link startBuyWalk} was handed by this owner; anything else on the walk stays. A purchase
     * already sent is still watched for its answer, but not offered again.
     * @param {string} owner
     * @param {Array<string>} [keep] - Item hrids the owner still wants
     * @returns {boolean} Whether anything was dropped
     */
    dropBuyWalk(owner, keep = []) {
        const dropped = (item) => Boolean(owner) && item?.owner === owner && !keep.includes(item.itemHrid);
        const queue = this._buyQueue || [];
        const rest = queue.filter((item) => !dropped(item));
        const step = dropped(this._buyStep?.item) ? this._buyStep : null;
        if (!step && rest.length === queue.length) return false;
        this._buyQueue = rest;
        if (step?.pressed) {
            step.dropped = true;
        } else if (step) {
            this._closeBuyForm(step);
            this._endBuyStep(step, '');
        }
        this._syncBuyProofListeners();
        this._refreshBuyUi();
        return true;
    }

    _startBuyAll(queue) {
        this._buyWidgetHidden = false;
        const step = this._buyStep;
        const unanswered = (this._buyQueue || []).filter((item) => item.watch && !item.watch.proven);
        const items = queue.map((item) => ({ ...item }));
        const sameItem = (other) => items.find((item) => item.itemHrid === other.itemHrid && !item.watch);
        // A press still unanswered stays watched in the new walk, and its item is not listed twice
        for (const old of unanswered.reverse()) {
            const match = sameItem(old);
            if (match) items.splice(items.indexOf(match), 1);
            items.unshift(match ? { ...match, watch: old.watch } : old);
        }
        // The item of the step still standing: its purchase, once shown, is this entry's too
        const twin = step && sameItem(step);
        if (twin) twin.twinOf = step;
        this._buyQueue = items;
        if (!unanswered.length && !step?.watch) this._buyClaimedIds.clear();
        this._syncBuyProofListeners();
        this._advanceBuyQueue();
    }

    /** Open the queue's next buy form and re-offer the widget for the one after */
    _advanceBuyQueue() {
        // A form is still standing for the last item: it is that step's button that moves on, not this
        if (this._buyStep) return;
        const next = this._buyQueue?.shift();
        if (!next) {
            this._syncBuyWidget();
            return;
        }
        // Offered again after no answer: the answer may have come since, or can no longer come
        if (next.watch && this._checkBuyProof(next.watch)) {
            this._syncBuyProofListeners();
            this._noteBoughtAfterAll(this._buyItemName(next.itemHrid), next.watch.partial);
            return;
        }
        if (next.watch && this._cannotTell(next.watch)) {
            this._syncBuyProofListeners();
            this._buyNote = this._cannotTellNote(this._buyItemName(next.itemHrid));
            showToast(this._buyNote, { kind: 'warn' });
            this._refreshBuyUi();
            return;
        }
        // Priced at open time, not at queue time — the earlier buys in the
        // walk may themselves have moved the book
        const prices = getItemPrices(next.itemHrid);
        const ask = Number(prices?.ask) > 0 ? Number(prices.ask) : null;
        const bid = Number(prices?.bid) > 0 ? Number(prices.bid) : null;
        const strategy = buyStrategy({
            count: next.count,
            ask,
            bid,
            // The lab has no running-out clock; combat rows pass their own
            secondsLeft: Number.isFinite(next.secondsLeft) ? next.secondsLeft : Infinity,
            fillSeconds: this._fillSeconds(next.itemHrid, next.count),
            maxSpreadPct: this._buyNumber('market_consumableBuyMaxSpreadPct', 2),
            minSavingCoins: this._buyNumber('market_consumableBuyMinSaving', 0),
            minOrderValue: this._buyNumber('market_consumableBuyMinOrderValue', 0),
            instantWithinHours: this._buyNumber('market_consumableBuyInstantWithinHours', 24),
        });
        this._buyNote = '';
        const step = this._beginBuyStep(next, strategy);
        this._buy({ itemHrid: next.itemHrid }, next.count, strategy, step);
        this._syncBuyWidget();
    }

    /**
     * Whether a walk step may offer to press the game's confirm for the form it opens.
     *
     * Only when the form is one this panel opens itself (the setting is on and the market bundle's
     * shortcuts are there), so a step never promises a Buy for a form nobody opened. An Iron Cow has
     * no market to buy from.
     * @param {Object|null} strategy - From `buyStrategy`
     * @returns {boolean}
     */
    _buyConfirmAvailable(strategy) {
        if (!strategy || !window.Toolasha?.Market?.marketplaceShortcuts) return false;
        return this._buyPressAllowed();
    }

    /**
     * The settings-and-mode half of {@link _buyConfirmAvailable}, asked again at press time: the
     * setting may have been turned off, or the character changed, since the step began.
     * @returns {boolean}
     */
    _buyPressAllowed() {
        return Boolean(config.getSetting('market_consumableBuyOpenRecommended')) && !isIronCowCharacter();
    }

    /**
     * Start the step for the item the walk just opened, or null when no form will be opened for it.
     * @param {{itemHrid: string, count: number}} next - The queued item
     * @param {Object|null} strategy - From `buyStrategy`
     * @returns {Object|null} The step, in phase `opening`
     */
    _beginBuyStep(next, strategy) {
        this._stopBuyStepWatch(this._buyStep);
        this._buyStep = null;
        if (!this._buyConfirmAvailable(strategy)) return null;
        const step = {
            // The queue entry, put back as it was if the game never answers
            item: next,
            // What would show this item was bought: set at the press, or carried by a re-offered item
            watch: next.watch || null,
            proofDeadline: 0,
            itemHrid: next.itemHrid,
            name: this._buyItemName(next.itemHrid),
            count: next.count,
            mode: strategy.mode === 'instant' ? 'instant' : 'order',
            // opening -> ready (the form is up for exactly this item) -> sent (our press, or the player's)
            // -> waiting (the form closed, the purchase not yet shown by the game)
            phase: 'opening',
            pressed: false,
            seen: false,
            seenAt: 0,
            armedAt: Infinity,
            kind: null,
            note: '',
            characterId: currentCharacterId(),
            deadline: 0,
            poll: null,
            nativeStop: null,
            refusalUnsub: null,
            refusalTimer: null,
        };
        this._buyStep = step;
        return step;
    }

    /** @param {string} itemHrid @returns {string} */
    _buyItemName(itemHrid) {
        return dataManager.getItemDetails?.(itemHrid)?.name || String(itemHrid).split('/').pop();
    }

    /** Redraw whichever control is showing: the inline row while the panel is up, else the floating one */
    _refreshBuyUi() {
        if (this.panel && !this.minimizeCtl?.collapsed) this._render();
        else this._syncBuyWidget();
    }

    /**
     * The form has been asked for: watch the game's modal until it shows this item's buy form, and
     * until it goes away again.
     * @param {Object} step - The walk step
     */
    _watchBuyStep(step) {
        if (this._buyStep !== step || step.poll) return;
        step.deadline = Date.now() + BUY_FORM_WAIT_MS;
        step.poll = setInterval(() => this._pollBuyStep(step), BUY_STEP_POLL_MS);
        this._pollBuyStep(step);
    }

    /** One look at the modal for a step */
    _pollBuyStep(step) {
        if (this._buyStep !== step) {
            this._stopBuyStepWatch(step);
            return;
        }
        if (step.characterId !== currentCharacterId()) {
            this._endBuyStep(step, '');
            return;
        }
        if (step.phase === 'waiting') {
            this._pollBuyProof(step);
            return;
        }
        const modal = this._buyFormModal(step);
        const problem = buyModalIdentityProblem(modal, step.itemHrid, step.name);
        if (!problem) {
            if (!step.seen) {
                step.seen = true;
                step.seenAt = Date.now();
                step.kind = buyFormKind(modal);
                this._watchNativeBuyConfirm(step);
            }
            // Ready once the quantity has been filled in (or a moment has passed, so a form the
            // player is editing still gets the press-time message instead of waiting forever)
            if (step.phase === 'opening' && (modalQuantity(modal) === step.count || Date.now() - step.seenAt > 1500)) {
                step.phase = step.pressed ? 'sent' : 'ready';
                step.armedAt = Date.now() + BUY_ARM_MS;
                this._refreshBuyUi();
                // The button comes alive once the delay has passed
                setTimeout(() => {
                    if (this._buyStep === step && step.phase === 'ready') this._refreshBuyUi();
                }, BUY_ARM_MS + 10);
            }
            return;
        }
        // The form went away, or another one took its place: this item is dealt with, bought or not
        if (step.seen) {
            this._finishBuyStep(step);
            return;
        }
        if (Date.now() > step.deadline) {
            this._endBuyStep(step, `The buy form for ${step.name} did not open.`, true);
        }
    }

    /**
     * The open modal that is this step's buy form, else the first modal open. The game can have another
     * modal up in front of the form, which must not read as the form having closed.
     * @param {Object} step - The walk step
     * @returns {Element|null}
     */
    _buyFormModal(step) {
        const modals = Array.from(document.querySelectorAll(MODAL_SELECTOR));
        return modals.find((modal) => !buyModalIdentityProblem(modal, step.itemHrid, step.name)) || modals[0] || null;
    }

    /**
     * The form closed. Unpressed, the item is dealt with. Pressed, a closed form says nothing (the game
     * closes it even when it drops the order), so the step waits to see the purchase.
     * @param {Object} step - The walk step
     */
    _finishBuyStep(step) {
        if (!step.pressed) {
            this._endBuyStep(step, `${step.name} was closed without buying.`, true);
            return;
        }
        if (step.watch?.proven) {
            this._completeBuyStep(step);
            return;
        }
        step.phase = 'waiting';
        step.proofDeadline = Date.now() + BUY_PROOF_WAIT_MS;
        this._refreshBuyUi();
    }

    /**
     * What would show that a press bought something, read before the press goes out.
     * @param {Object} step - The walk step
     * @param {number|null} [quantity] - What the form submits, when the player may have edited it
     * @returns {Object} The watch
     */
    _newBuyWatch(step, quantity = null) {
        const own = (dataManager.getMarketListings?.() || []).filter((row) => row?.itemHrid === step.itemHrid);
        return {
            itemHrid: step.itemHrid,
            characterId: step.characterId,
            kind: step.kind || step.mode,
            count: quantity ?? step.count,
            knownIds: new Set(own.map((row) => row.id)),
            lastHeld: heldInInventory(dataManager.getInventory?.(), step.itemHrid),
            sentAt: Date.now(),
            // The whole amount has arrived in the bag: weaker than a listing row, see `_checkBuyProof`
            rose: false,
            // Set once the item has been offered again
            offered: false,
            proven: false,
            partial: '',
        };
    }

    /** Whether the connection has dropped since the press, taking any answer to it along */
    _droppedSince(watch) {
        return connectionState.isConnected?.() === false || connectionState.lastDisconnectedAt >= watch.sentAt;
    }

    /**
     * An instant buy whose answer was lost with the connection: the filled listing is not sent again, and
     * items used meanwhile can hide what arrived. Offering it again could buy it twice.
     */
    _cannotTell(watch) {
        return watch.kind === 'instant' && this._droppedSince(watch);
    }

    _cannotTellNote(name) {
        return `Could not tell whether ${name} was bought (the connection dropped). Check your inventory.`;
    }

    /**
     * Whether the game has shown this purchase: a buy listing that did not exist at the press (an instant
     * buy sends a filled one, just after the inventory update). An older order filling or being cancelled is
     * not proof. For an instant buy, the whole count arriving in the bag (any rise, after a reconnect) is
     * kept as `rose`: it could also be loot, cooking or a collected order, so it decides only when no row
     * has come by the deadline, or once the item has been offered again.
     * @param {Object} watch - From `_newBuyWatch`
     * @param {Array<Object>} [rows] - The listings a message carried; the current list when omitted
     * @returns {boolean}
     */
    _checkBuyProof(watch, rows = dataManager.getMarketListings?.()) {
        if (watch.proven) return true;
        if (watch.characterId !== currentCharacterId()) return false;
        const row = (rows || []).find(
            (listing) =>
                listing &&
                !listing.isSell &&
                listing.itemHrid === watch.itemHrid &&
                !(Number(listing.enhancementLevel) > 0) &&
                !watch.knownIds.has(listing.id) &&
                !this._buyClaimedIds.has(listing.id)
        );
        if (row) {
            this._buyClaimedIds.add(row.id);
            const filled = Number(row.filledQuantity) || 0;
            if (watch.kind === 'instant' && row.status !== '/market_listing_status/active' && filled < watch.count) {
                const name = this._buyItemName(watch.itemHrid);
                watch.partial = `Only ${formatWithSeparator(filled)} of ${formatWithSeparator(watch.count)} ${name} were bought.`;
            }
            watch.proven = true;
            return true;
        }
        const held = heldInInventory(dataManager.getInventory?.(), watch.itemHrid);
        // Posting an order brings nothing into the bag, so a rise there proves only an instant buy.
        // Compared with the last look, not the press: a drink used meanwhile must not hide the arrival
        const rise = held - watch.lastHeld;
        const enough = rise >= watch.count || (rise > 0 && this._droppedSince(watch));
        if (watch.kind === 'instant' && enough && Date.now() - watch.sentAt <= BUY_RISE_PROOF_MS) watch.rose = true;
        watch.lastHeld = held;
        if (watch.offered && watch.rose) watch.proven = true;
        return watch.proven;
    }

    /** Subscribe to purchases while any press is unproven, and only then */
    _syncBuyProofListeners() {
        const wanted = Boolean(
            (this._buyStep?.watch && !this._buyStep.watch.proven) || this._buyQueue?.some((item) => item.watch)
        );
        if (wanted === Boolean(this._buyProofHandlers)) return;
        if (wanted) {
            this._buyProofHandlers = {
                market_listings_updated: (data) => this._onBuyProof(data?.endMarketListings || []),
                items_updated: () => this._onBuyProof([]),
            };
            for (const [event, handler] of Object.entries(this._buyProofHandlers)) dataManager.on(event, handler);
            return;
        }
        for (const [event, handler] of Object.entries(this._buyProofHandlers)) dataManager.off(event, handler);
        this._buyProofHandlers = null;
    }

    /**
     * A listing or inventory message: settle whatever it proves, late answers included.
     * @param {Array<Object>} rows - The listings the message carried
     */
    _onBuyProof(rows) {
        // Items offered again first: theirs is the older press
        for (const item of [...(this._buyQueue || [])]) {
            if (!item.watch || !this._checkBuyProof(item.watch, rows)) continue;
            this._buyQueue.splice(this._buyQueue.indexOf(item), 1);
            this._noteBoughtAfterAll(this._buyItemName(item.itemHrid), item.watch.partial);
        }
        const step = this._buyStep;
        if (step?.watch && !step.watch.proven && this._checkBuyProof(step.watch, rows)) {
            if (step.phase === 'waiting') this._completeBuyStep(step);
            else if (!step.pressed) this._endLateBoughtStep(step);
        }
        this._syncBuyProofListeners();
    }

    /** A late answer for an item that had been offered again: say so and drop the offer */
    _noteBoughtAfterAll(name, partial = '') {
        this._buyNote = partial || `${name} was bought after all.`;
        showToast(this._buyNote, { kind: 'warn' });
        this._refreshBuyUi();
    }

    /** Close a step's form. Only one that is this step's: one the player swapped in is theirs */
    _closeBuyForm(step) {
        const modal = this._buyFormModal(step);
        if (modal && !buyModalIdentityProblem(modal, step.itemHrid, step.name)) {
            modal.querySelector('[class*="Modal_closeButton"]')?.click();
        }
    }

    /** The re-offered item's form is open and its first press has now been answered: close it unpressed */
    _endLateBoughtStep(step) {
        this._closeBuyForm(step);
        this._buyQueue = (this._buyQueue || []).filter((item) => item.twinOf !== step);
        this._endBuyStep(step, step.watch?.partial || `${step.name} was bought after all.`, true);
    }

    /** The purchase was shown by the game: the step is done */
    _completeBuyStep(step) {
        this._buyQueue = (this._buyQueue || []).filter((item) => item.twinOf !== step);
        const partial = step.watch?.partial || '';
        this._endBuyStep(step, partial, Boolean(partial));
    }

    /** One look, after the form closed, for the purchase */
    _pollBuyProof(step) {
        // No answer can arrive with the game disconnected, so that time does not count against it
        if (connectionState.isConnected?.() === false) {
            step.proofDeadline = Date.now() + BUY_PROOF_WAIT_MS;
            return;
        }
        if (this._checkBuyProof(step.watch)) {
            this._completeBuyStep(step);
            return;
        }
        if (Date.now() < step.proofDeadline) return;
        if (step.watch.rose) this._completeBuyStep(step);
        else if (this._cannotTell(step.watch)) this._endBuyStep(step, this._cannotTellNote(step.name), true);
        else this._requeueBuy(step, `${step.name}: no answer yet. Check My Listings before buying again.`);
    }

    /**
     * Put a pressed but unproven item back at the front of the queue, still watched, so that Next offers
     * it again and a late answer takes it out.
     */
    _requeueBuy(step, note) {
        if (step.dropped) {
            this._endBuyStep(step, note, true);
            return;
        }
        const queue = this._buyQueue || [];
        // A walk started while this step stood may already list the item: one entry, the newer one
        const listed = queue.find((item) => item.itemHrid === step.itemHrid && !item.watch);
        if (listed) queue.splice(queue.indexOf(listed), 1);
        step.watch.offered = true;
        queue.unshift({ ...(listed || step.item), watch: step.watch });
        this._buyQueue = queue;
        this._endBuyStep(step, note, true);
    }

    /** Stop everything a step is listening to. Idempotent. */
    _stopBuyStepWatch(step) {
        if (!step) return;
        clearInterval(step.poll);
        step.poll = null;
        step.nativeStop?.();
        step.nativeStop = null;
        this._stopBuyRefusalWatch(step);
    }

    /**
     * End a step. The button goes back to Next (or the walk ends when nothing is left). The step's
     * item counts as dealt with whether or not it was bought, the way Bulk Sell counts a closed modal.
     * @param {Object} step - The step
     * @param {string} note - Shown on the walk until the next item opens
     * @param {boolean} [toast] - Also say it in a toast (an item that was not bought)
     */
    _endBuyStep(step, note, toast = false) {
        this._stopBuyStepWatch(step);
        if (this._buyStep !== step) return;
        this._buyStep = null;
        this._buyNote = note || '';
        if (toast && note) showToast(note, { kind: 'warn' });
        this._syncBuyProofListeners();
        this._refreshBuyUi();
    }

    /** Stop the walk with nothing left standing: no queue, no step */
    _dropBuyWalk() {
        this._stopBuyStepWatch(this._buyStep);
        this._buyStep = null;
        this._buyNote = '';
        this._buyQueue = [];
        this._buyClaimedIds.clear();
        this._syncBuyProofListeners();
    }

    /** The ✕: stop the whole walk; the shortfall stays on the panel */
    _cancelBuyWalk() {
        this._dropBuyWalk();
        this._buyWidgetHidden = true;
    }

    /** Skip: give up on this item's form (closing it) and go back to Next */
    _skipBuyStep() {
        const step = this._buyStep;
        if (!step) return;
        // After Buy was sent the press is out; Skip only moves on (a press that never landed must not
        // leave the walk stuck), and the form, if still up, is left for the player to read
        if (step.phase === 'sent' || step.phase === 'waiting') {
            this._endBuyStep(step, `Moved on from ${step.name}; check My Listings and your inventory.`);
            return;
        }
        this._closeBuyForm(step);
        this._endBuyStep(step, `Skipped ${step.name}.`);
    }

    /**
     * What the walk's one main button says and does right now.
     * @returns {{label: string, title: string, enabled: boolean, action: 'next'|'confirm'|'none'}}
     */
    _buyPrimary() {
        const step = this._buyStep;
        if (step) {
            const qty = formatWithSeparator(step.count);
            if (step.phase === 'opening') {
                return {
                    label: `Opening ${step.name}…`,
                    title: 'Waiting for the buy form to open.',
                    enabled: false,
                    action: 'none',
                };
            }
            if (step.phase === 'waiting') {
                return {
                    label: 'Waiting for the game…',
                    title: 'The form closed; waiting for the game to show the purchase. Nothing is pressed.',
                    enabled: false,
                    action: 'none',
                };
            }
            if (step.phase === 'sent') {
                return {
                    label: step.mode === 'order' ? 'Order sent…' : 'Sent…',
                    title: 'Confirm sent — waiting for the game to answer and close the form. Nothing more is pressed for this item.',
                    enabled: false,
                    action: 'none',
                };
            }
            const verb = step.mode === 'order' ? 'Post buy order' : 'Buy';
            return {
                label: `${verb} ${step.name} ×${qty}`,
                title:
                    (step.note ? `Can’t confirm: ${step.note}\n` : '') +
                    'Press the game’s own confirm button for you. Refuses unless the open form is for exactly ' +
                    'this item and quantity, and presses it once.',
                // Held off for a moment after the label flips, so an impatient second Next press lands on
                // a disabled button
                enabled: Date.now() >= step.armedAt,
                action: 'confirm',
            };
        }
        const next = this._buyQueue?.[0];
        const left = this._buyQueue?.length || 0;
        return {
            label: next ? `▶ Next: ${this._buyItemName(next.itemHrid)} (${left} left)` : '▶ Next',
            title: 'Open this item’s recommended buy form. One press, one form.',
            enabled: Boolean(next),
            action: 'next',
        };
    }

    /**
     * The game's confirm button for this step, or why it may not be pressed.
     *
     * The whole safety envelope of confirming from the walk: the open modal has to be a buy form for
     * exactly the item and quantity this step queued, the kind of form it opened, with a confirm
     * button the game has not disabled. Anything else refuses and says why.
     * @param {Object} step - The walk step
     * @returns {{button: HTMLButtonElement}|{why: string}}
     */
    _buyConfirmTarget(step) {
        const modal = this._buyFormModal(step);
        const wrong = buyModalIdentityProblem(modal, step.itemHrid, step.name);
        if (wrong) return { why: wrong };
        if (step.kind && buyFormKind(modal) !== step.kind) return { why: 'the buy form changed kind' };
        const quantity = modalQuantity(modal);
        if (quantity === null) return { why: 'the modal quantity cannot be read' };
        if (quantity !== step.count) return { why: `the modal says ${quantity}, not the queued ${step.count}` };
        const button = findBuyConfirmButton(modal);
        if (!button) return { why: 'the modal’s own confirm button was not found' };
        if (isButtonDisabled(button)) {
            return { why: 'the game’s confirm is disabled (not enough coins, or nothing for sale at this price)' };
        }
        return { button };
    }

    /** The walk button pressed while a step is ready: press the game's confirm, once */
    _onBuyConfirmClick() {
        const clickedAt = Date.now();
        const step = this._buyStep;
        if (!step || step.phase !== 'ready' || step.pressed) return;
        if (step.characterId !== currentCharacterId()) {
            this._endBuyStep(step, '');
            return;
        }
        // Still inside the arm delay: an impatient extra press of the button that was Next a moment ago
        if (Date.now() < step.armedAt) return;
        // Offered again after no answer: looked at once more before anything is bought a second time
        if (step.watch && this._checkBuyProof(step.watch)) {
            this._endLateBoughtStep(step);
            return;
        }
        if (step.watch && this._cannotTell(step.watch)) {
            this._endBuyStep(step, this._cannotTellNote(step.name), true);
            return;
        }
        if (!this._buyPressAllowed()) {
            this._refuseBuyConfirm(step, 'the recommended-form setting is off (or this is an Iron Cow)');
            return;
        }
        const target = this._buyConfirmTarget(step);
        if (target.why) {
            this._refuseBuyConfirm(step, target.why);
            return;
        }
        // Marked before anything is pressed: a second click lands on a step that is already sent
        const earlier = step.watch;
        step.watch = this._newBuyWatch(step);
        step.pressed = true;
        step.phase = 'sent';
        step.note = '';
        this._watchBuyRefusal(step);
        this._syncBuyProofListeners();
        const handBack = (why) => {
            step.pressed = false;
            step.phase = 'ready';
            step.watch = earlier;
            this._stopBuyRefusalWatch(step);
            this._syncBuyProofListeners();
            if (step.dropped) {
                this._closeBuyForm(step);
                this._endBuyStep(step, '');
                return;
            }
            this._refuseBuyConfirm(step, why);
        };
        // After this click handler has returned, on the live button re-found from the DOM and checked
        // again. Through the game's own handler: the game silently drops an order sent by a scripted
        // click that comes late after the player's. The panel is redrawn only after the press.
        setTimeout(() => {
            if (this._buyStep !== step || !step.pressed) return;
            const again = this._buyPressAllowed()
                ? this._buyConfirmTarget(step)
                : { why: 'the setting was turned off' };
            if (again.why) {
                handBack(again.why);
                return;
            }
            if (Date.now() - clickedAt > BUY_PRESS_MAX_LAG_MS) {
                handBack('the page was too busy to send it in time, so press again');
                return;
            }
            if (!walkPostAllowed(again.button)) {
                handBack('the price you typed is far off: see the form, then press again');
                return;
            }
            if (clickThroughReact(again.button, { reactFirst: true, ownHandlerOnly: true }) === 'none') {
                handBack('the game’s confirm could not be pressed, so press it yourself');
                return;
            }
            this._refreshBuyUi();
        }, 0);
    }

    /** Say why a press did nothing, on the button and in a toast */
    _refuseBuyConfirm(step, why) {
        step.note = why;
        showToast(`Not buying ${step.name}: ${why}.`, { kind: 'warn' });
        this._refreshBuyUi();
    }

    /**
     * Notice the player pressing the game's own confirm: that is this step's purchase just as ours is,
     * so the walk's button must not press a second one. Only marks; the click is never touched.
     */
    _watchNativeBuyConfirm(step) {
        step.nativeStop?.();
        const markSent = (modal) => {
            // Read before the game's own handler runs: this listener is on the capture phase
            step.watch = this._newBuyWatch(step, modalQuantity(modal));
            step.pressed = true;
            step.phase = 'sent';
            step.note = '';
            this._watchBuyRefusal(step);
            this._syncBuyProofListeners();
            this._refreshBuyUi();
        };
        const submitsHere = (modal, button) => {
            if (!button || button !== findBuyConfirmButton(modal) || isButtonDisabled(button)) return false;
            if (buyModalIdentityProblem(modal, step.itemHrid, step.name)) return false;
            const quantity = modalQuantity(modal);
            return !(quantity !== null && quantity <= 0);
        };
        const onClick = (event) => {
            if (this._buyStep !== step || step.pressed) return;
            const modal = event.target?.closest?.(MODAL_SELECTOR);
            if (!modal) return;
            if (submitsHere(modal, event.target.closest('button'))) markSent(modal);
        };
        document.addEventListener('click', onClick, true);
        step.nativeStop = () => {
            document.removeEventListener('click', onClick, true);
        };
    }

    /** A server refusal right after the press hands the step back to the player */
    _watchBuyRefusal(step) {
        this._stopBuyRefusalWatch(step);
        step.refusalUnsub = onServerNotice((notice) => {
            if (this._buyStep !== step || !step.pressed) {
                this._stopBuyRefusalWatch(step);
                return;
            }
            if (notice.level !== 'error' || !SALE_REFUSAL_KEYS.includes(notice.key)) return;
            // Never re-armed: an error inside the window can belong to something else, and an
            // orderNotFulfilled can follow a partial fill. The Buy state ends and the player checks; the
            // item is offered again only when nothing of it has been seen arriving.
            const note =
                `The game answered ${step.name} with an error (${notice.key.replace('errorNotification.', '')}). ` +
                'Check My Listings and your inventory, and finish by hand if needed.';
            if (this._checkBuyProof(step.watch) || step.watch.rose) this._endBuyStep(step, note, true);
            else this._requeueBuy(step, note);
        });
        step.refusalTimer = setTimeout(() => this._stopBuyRefusalWatch(step), BUY_REFUSAL_WINDOW_MS);
    }

    _stopBuyRefusalWatch(step) {
        clearTimeout(step.refusalTimer);
        step.refusalTimer = null;
        step.refusalUnsub?.();
        step.refusalUnsub = null;
    }

    /**
     * Show the floating control only while a walk is active and the panel is
     * hidden or minimized.
     *
     * A walk outlives the panel by design — `_buy` hides the panel to leave the
     * marketplace unobstructed — so the widget survives a hidden panel whenever
     * a queue is still running.
     * @private
     */
    _syncBuyWidget() {
        // A step still standing counts: the last item has left the queue but its form is open
        const walking = Boolean(this._buyQueue?.length || this._buyStep);
        const panelShowsControls = Boolean(this.panel && !this.minimizeCtl?.collapsed);
        const needsFloatingControl = walking && !panelShowsControls;
        if (this._buyWidgetHidden || !needsFloatingControl) {
            this._removeBuyWidget();
            return;
        }
        this._renderBuyWidget();
    }

    /**
     * The Buy-all walk's floating control: which shortfall to walk, what the
     * next press opens, and the rules the recommendation is made by.
     * @private
     */
    _renderBuyWidget() {
        if (!this.buyWidget || !document.body.contains(this.buyWidget.element)) {
            const widget = createFloatingWidget({
                id: BUY_CHIP_ID,
                top: '160px',
                right: '24px',
                zIndex: config.Z_FLOATING_PANEL,
                positionKey: BUY_WIDGET_POSITION_KEY,
                position: this._buyWidgetPosition,
                onMove: (position) => {
                    this._buyWidgetPosition = position;
                },
            });
            blockHeldKey(widget.main);
            widget.main.addEventListener('click', () => this._onBuyWidgetClick());
            widget.close.title = 'Stop here — the rest of the shortfall stays on the panel.';
            widget.close.addEventListener('click', () => {
                this._cancelBuyWalk();
                this._removeBuyWidget();
            });
            widget.gear.addEventListener('click', () => {
                this._buySettingsOpen = widget.settingsOpen;
                this._renderBuyWidgetSettings();
            });

            const picker = document.createElement('select');
            picker.className = `${BUY_CHIP_ID}-source`;
            picker.classList.add('toolasha-select');
            picker.style.cssText =
                `border:1px solid ${COLORS.border}; border-radius:5px; background:rgba(20,26,44,0.95); ` +
                `color:${COLORS.text}; font-size:12px; padding:2px 4px; max-width:150px; cursor:pointer; ` +
                'font-family:inherit;';
            picker.addEventListener('change', () => {
                this._buySource = picker.value;
            });
            widget.extras.appendChild(picker);

            // Skip keeps its own slot beside the main button, so an impatient extra click on
            // Buy can never be the thing that gives up an item one press from bought
            const skip = document.createElement('button');
            skip.className = `${BUY_CHIP_ID}-skip`;
            skip.textContent = 'Skip';
            skip.title = 'Give up on this item (closing its form) and go back to Next.';
            styleGameButton(skip, 'quiet', true);
            skip.addEventListener('click', () => this._skipBuyStep());
            widget.extras.appendChild(skip);

            document.body.appendChild(widget.element);
            this.buyWidget = widget;
            if (this._buySettingsOpen) widget.setSettingsOpen(true);
            this._renderBuyWidgetSettings();
        }

        const widget = this.buyWidget;
        const next = this._buyQueue?.[0];
        const picker = widget.extras.querySelector(`.${BUY_CHIP_ID}-source`);
        const skip = widget.extras.querySelector(`.${BUY_CHIP_ID}-skip`);
        const sources = this._buyQueues || [];
        const walking = Boolean(next || this._buyStep);
        picker.style.display = !walking && sources.length > 1 ? '' : 'none';
        if (skip) skip.style.display = this._buyStep ? '' : 'none';
        if (!walking) {
            const signature = sources.map((source) => `${source.label}:${source.queue.length}`).join('|');
            if (picker.dataset.signature !== signature) {
                picker.dataset.signature = signature;
                picker.textContent = '';
                for (const source of sources) {
                    const option = document.createElement('option');
                    option.value = source.label;
                    option.textContent = `${source.label} (${source.queue.length})`;
                    picker.appendChild(option);
                }
            }
            if (!sources.some((source) => source.label === this._buySource)) {
                this._buySource = sources[0]?.label || null;
            }
            picker.value = this._buySource || '';
            const chosen = sources.find((source) => source.label === this._buySource) || sources[0];
            widget.main.textContent = '▶ Walk buys';
            widget.main.disabled = !chosen;
            return;
        }
        const primary = this._buyPrimary();
        widget.main.textContent = primary.label;
        widget.main.title = this._buyNote ? `${this._buyNote}\n${primary.title}` : primary.title;
        widget.main.disabled = !primary.enabled;
    }

    _onBuyWidgetClick() {
        // A form is standing: the button is that step's Buy (or has nothing to do while it opens or sends)
        if (this._buyStep) {
            this._onBuyConfirmClick();
            return;
        }
        if (this._buyQueue?.length) {
            this._advanceBuyQueue();
            return;
        }
        const sources = this._buyQueues || [];
        const chosen = sources.find((source) => source.label === this._buySource) || sources[0];
        if (chosen) this._startBuyAll(chosen.queue);
    }

    _renderInlineBuyWalk() {
        const walking = Boolean(this._buyQueue?.length || this._buyStep);
        const sources = this._buyQueues || [];
        if (!walking && !sources.length) return null;
        const row = document.createElement('div');
        row.className = 'toolasha-consumables-inline-walk';
        Object.assign(row.style, {
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 8px',
            border: `1px solid ${COLORS.border}`,
            borderRadius: '5px',
            minWidth: '0',
            maxWidth: '100%',
            boxSizing: 'border-box',
        });
        const status = document.createElement('span');
        Object.assign(status.style, {
            flex: '1 1 140px',
            minWidth: '0',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
        });
        const nextButton = document.createElement('button');
        nextButton.className = 'toolasha-consumables-inline-next';
        styleGameButton(nextButton, 'quiet', true);
        Object.assign(nextButton.style, {
            whiteSpace: 'nowrap',
            flex: '0 0 auto',
        });
        const picker = document.createElement('select');
        picker.className = `${BUY_CHIP_ID}-source toolasha-select`;
        picker.style.cssText =
            `flex:0 1 180px; width:180px; min-width:0; max-width:100%; box-sizing:border-box; ` +
            `border:1px solid ${COLORS.border}; border-radius:3px; background:rgba(20,26,44,0.95); ` +
            `color:${COLORS.text}; font-size:11px; padding:3px 6px; cursor:pointer; font-family:inherit;`;
        const cancel = document.createElement('button');
        cancel.className = 'toolasha-consumables-inline-cancel';
        cancel.textContent = '✕';
        Object.assign(cancel.style, {
            background: 'none',
            border: 'none',
            color: COLORS.textDim,
            cursor: 'pointer',
            fontSize: '13px',
            padding: '2px 4px',
            flex: '0 0 auto',
        });

        if (walking) {
            const step = this._buyStep;
            const next = this._buyQueue[0];
            const primary = this._buyPrimary();
            if (step) {
                status.textContent = `${step.name} ×${formatWithSeparator(step.count)}${
                    this._buyQueue.length ? ` (${this._buyQueue.length} more after)` : ''
                }${step.note ? ` — can’t confirm: ${step.note}` : ''}`;
                status.title = status.textContent;
                nextButton.textContent = primary.label;
            } else {
                const itemName = this._buyItemName(next.itemHrid);
                status.textContent = `${this._buyNote ? `${this._buyNote} ` : ''}Next: ${itemName} (${
                    this._buyQueue.length
                } left)`;
                nextButton.textContent = '▶ Next';
            }
            nextButton.title = primary.title;
            nextButton.disabled = !primary.enabled;
            blockHeldKey(nextButton);
            nextButton.addEventListener('click', () => this._onBuyWidgetClick());
            cancel.title = 'Stop the walk; the remaining shortfall stays on the panel.';
            cancel.addEventListener('click', () => {
                this._cancelBuyWalk();
                this._render();
            });
            if (step) {
                const skip = document.createElement('button');
                skip.className = 'toolasha-consumables-inline-skip';
                skip.textContent = 'Skip';
                skip.title = 'Give up on this item (closing its form) and go back to Next.';
                styleGameButton(skip, 'quiet', true);
                skip.style.flex = '0 0 auto';
                skip.addEventListener('click', () => this._skipBuyStep());
                row.append(status, nextButton, skip, cancel);
                return row;
            }
            row.append(status, nextButton, cancel);
            return row;
        }

        for (const source of sources) {
            const option = document.createElement('option');
            option.value = source.label;
            option.textContent = `${source.label} (${source.queue.length})`;
            picker.appendChild(option);
        }
        if (!sources.some((source) => source.label === this._buySource)) this._buySource = sources[0].label;
        picker.value = this._buySource;
        picker.addEventListener('change', () => (this._buySource = picker.value));
        status.textContent = `${sources.length} shortfall${sources.length === 1 ? '' : 's'} ready`;
        nextButton.textContent = '▶ Walk buys';
        nextButton.title = 'Open each recommended buy form in turn, one item per click.';
        blockHeldKey(nextButton);
        nextButton.addEventListener('click', () => this._onBuyWidgetClick());
        cancel.hidden = true;
        row.append(status, picker, nextButton);
        return row;
    }

    _renderInlineBuySettings() {
        if (!this._buySettingsOpen) return null;
        const settings = document.createElement('div');
        settings.className = 'toolasha-consumables-buy-settings-drawer';
        Object.assign(settings.style, {
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            padding: '6px 8px',
            border: `1px solid ${COLORS.border}`,
            borderRadius: '5px',
        });
        this._renderBuySettings(settings);
        return settings;
    }

    /**
     * The buy-decision rules, written straight into the settings the
     * recommendation already reads.
     * @private
     */
    _renderBuySettings(container) {
        container.replaceChildren();
        container.append(
            widgetDivider(),
            widgetNote('Any one of these makes a buy open Buy Now instead of a buy order. 0 turns a rule off.')
        );
        for (const tunable of BUY_TUNABLES) {
            container.appendChild(widgetNumberRow(tunable));
        }
        container.appendChild(
            widgetCheckboxRow({
                key: 'market_consumableBuyOpenRecommended',
                label: 'Open the recommended order form',
                title: 'Off: a buy opens the item in the marketplace with the quantity parked, and you pick the form. The walk’s Buy button needs this on, since it presses the confirm of the form this opens.',
            })
        );
    }

    _renderBuyWidgetSettings() {
        const widget = this.buyWidget;
        if (widget?.settingsOpen) this._renderBuySettings(widget.settings);
    }

    /** @private */
    _removeBuyWidget() {
        this.buyWidget?.remove();
        this.buyWidget = null;
        document.getElementById(BUY_CHIP_ID)?.remove();
    }

    /**
     * Remember a drawn section's soonest run-out with the moment it was drawn, so the folded header can
     * count it down without a render (a folded panel draws nothing).
     * @param {{secondsLeft: number, name?: string}} soonest
     * @private
     */
    _noteRunOut(soonest) {
        if (!Number.isFinite(soonest?.secondsLeft)) return;
        (this._runOutSections ||= []).push({ at: Date.now(), secondsLeft: soonest.secondsLeft, name: soonest.name });
    }

    /**
     * The folded header's line: the shortest "runs out in" of the last drawn sections, or nothing when none
     * has one. No run-out means nothing was measured (an unfought fight, a frozen skill, the Labyrinth tab, which
     * counts runs rather than time), not that the stock is enough.
     * @returns {string|null}
     * @private
     */
    _minimizedSummary() {
        const sections = this._runOutSections;
        if (!sections) return null;
        let soonest = null;
        for (const section of sections) {
            const left = Math.max(0, section.secondsLeft - (Date.now() - section.at) / 1000);
            if (!soonest || left < soonest.left) soonest = { left, name: section.name };
        }
        if (!soonest) return null;
        const what = soonest.name ? `${soonest.name} runs out` : 'Runs out';
        return `${what} in ${shortDuration(soonest.left)}`;
    }

    /**
     * Re-collect `_runOutSections` from current stock without drawing the body: the same forecasts and the
     * same first-to-run-out pick the sections use, for the tab on screen.
     * @private
     */
    _refreshRunOuts() {
        const running = runningActionTypeHrid();
        const tab = this._shownTab(running);
        const sections = [];
        this._runOutSections = sections;
        if (tab === 'skilling') {
            const skilling = this._shownSkill(running);
            if (!skilling) return;
            const view = skillingConsumables(skilling);
            if (!view.ready || !view.forecasts.length || view.frozen) return;
            const orderListings = dataManager.getMarketListings?.();
            const soonest = firstToRunOut(view.forecasts.map((entry) => withBuyOrders(entry, orderListings)));
            if (soonest) this._noteRunOut(soonest);
        } else if (tab !== 'labyrinth') {
            for (const player of this._players()) {
                const soonest = firstToRunOut(player.forecasts);
                if (soonest) this._noteRunOut(soonest);
            }
        }
    }

    _create() {
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        const openingPosition = centeredPanelPosition();
        Object.assign(this.panel.style, {
            position: 'fixed',
            top: `${openingPosition.top}px`,
            left: `${openingPosition.left}px`,
            zIndex: String(config.Z_FLOATING_PANEL),
            // Clamped so the first open on a phone is not wider than the screen
            width: `min(${DEFAULT_PANEL.width}px, 92vw)`,
            height: panelHeightCap(DEFAULT_PANEL.height),
            ...GAME_FRAME,
            color: COLORS.text,
            fontSize: '12px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        const header = this._header();
        this.panel.appendChild(header);

        this.bodyEl = document.createElement('div');
        Object.assign(this.bodyEl.style, {
            flex: '1',
            overflow: 'auto',
            padding: '8px 10px 10px',
            fontVariantNumeric: 'tabular-nums',
        });
        this.panel.appendChild(this.bodyEl);

        this.detachDrag = makeDraggable(this.panel, header, (position) => {
            saveGeometry(GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        this.detachResize = makeResizable(this.panel, {
            minWidth: 380,
            minHeight: 200,
            onResize: (size) => saveGeometry(GEOMETRY_KEY, size),
        });

        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);
        restoreGeometry(this.panel, GEOMETRY_KEY, { width: 380, height: 200 });

        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header,
            body: this.bodyEl,
            panelKey: GEOMETRY_KEY,
            beforeEl: header.lastElementChild,
            accent: COLORS.text,
            summary: () => this._minimizedSummary(),
            onToggle: (collapsed) => {
                if (collapsed) this._syncBuyWidget();
                else this._render();
            },
        });

        this._render();
        // Stock and rates both move as you play, and prices move under them
        this.refreshId = setInterval(() => this._tick(), REFRESH_MS);
        performanceMonitor.labelTimer(this.refreshId, 'consumablesPanel.tick');

        this._escapeReg = registerEscapeClose(() => this.hide());
    }

    /**
     * The five-second redraw, which leaves alone a panel nobody can see and a
     * control somebody is in the middle of.
     *
     * A redraw here rebuilds the whole body, and this panel is full of `<select>`
     * elements — the zone picker, the per-section source pickers. Rebuilding one
     * closes its dropdown, so a list read for more than five seconds shut itself
     * under the pointer, which reads as the panel refusing to be used rather than
     * as a redraw. A hidden tab and a folded panel are the other half: both draw
     * a body that is not on screen, and both end by drawing again — `show` and
     * expanding each re-render, and the interval picks the panel back up on its
     * next tick once the tab is visible.
     *
     * @private
     */
    _tick() {
        if (document.hidden) return;
        if (this.minimizeCtl?.collapsed) {
            // No body draw, but stock moves: re-read just the run-outs the folded line counts down from
            try {
                this._refreshRunOuts();
            } catch (error) {
                console.error('[ConsumablesPanel] Refreshing the folded run-outs failed:', error);
            }
            this.minimizeCtl.refreshSummary?.();
            return;
        }

        const active = document.activeElement;
        if (this.panel?.contains(active) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName)) return;

        this._render();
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

        const title = document.createElement('span');
        title.textContent = 'Consumables';
        title.style.fontWeight = 'bold';
        title.style.color = COLORS.accent;

        // The duration everything is measured against, on its own face rather
        // than behind a menu — every figure below it changes when it changes
        this.targetBtn = document.createElement('button');
        styleGameButton(this.targetBtn, 'quiet', true);
        this.targetBtn.title = 'How long the stock should last. Every shortfall below is measured against this.';
        this.targetBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            cycleTarget();
            this._render();
        });

        this.buySettingsButton = document.createElement('button');
        this.buySettingsButton.className = 'toolasha-consumables-buy-settings';
        this.buySettingsButton.textContent = '⚙';
        Object.assign(this.buySettingsButton.style, {
            background: 'none',
            border: 'none',
            color: COLORS.textDim,
            cursor: 'pointer',
            fontSize: '13px',
            padding: '2px 4px',
        });
        this.buySettingsButton.title = 'Buy settings';
        applyTouchTarget(this.buySettingsButton);
        this.buySettingsButton.addEventListener('click', (event) => {
            event.stopPropagation();
            if (this.minimizeCtl?.collapsed) this.minimizeCtl.setCollapsed(false);
            this._buySettingsOpen = !this._buySettingsOpen;
            this._render();
        });

        const spacer = document.createElement('div');
        spacer.style.flex = '1';

        const close = document.createElement('button');
        close.textContent = '✕';
        Object.assign(close.style, {
            background: 'none',
            border: 'none',
            color: COLORS.text,
            cursor: 'pointer',
            fontSize: '13px',
            padding: '2px 4px',
        });
        close.addEventListener('click', (event) => {
            event.stopPropagation();
            this.hide();
        });

        header.append(title, this.targetBtn, spacer, this.buySettingsButton, close);
        return header;
    }

    /**
     * @param {Object} [options]
     * @param {boolean} [options.force] - Swap the body in even while a dropdown has focus; for the
     *   redraw that choosing from that dropdown asks for
     */
    _render({ force = false } = {}) {
        if (!this.bodyEl) return;
        this.targetBtn.textContent = `Last ${this.target.label}`;

        // Drawn into a detached scratch box and swapped in only when the markup
        // actually changed — the same idiom as combat-panels.js `_render`. The
        // five-second tick otherwise tears down and re-lays-out a body of
        // identical pixels whenever stock, rates and prices have all held
        // still, which out of combat is most ticks. The source pickers set
        // their selection via `.value`, which is not in the markup on either
        // side of the compare — keeping the live DOM keeps the selection on
        // screen, and a real swap rebuilds it from the same stored state.
        const scratch = document.createElement('div');

        // Rebuilt from what this render finds short, so a section that has been
        // topped up stops being offered — on every pass, swap or no swap,
        // because the buy widget reads these queues rather than the DOM
        this._buyQueues = [];
        // The first-to-run-out figure of each section this render draws, for the folded header
        this._runOutSections = [];
        this._planShort = { who: currentCharacterId(), rows: [], unrated: 0, sections: 0 };

        // From the live body, not the scratch div (which has no width) and not
        // the viewport: a docked or resized panel can be narrow on a wide screen
        const bodyWidth = this.bodyEl?.clientWidth || 0;
        if (bodyWidth > 0) {
            if (bodyWidth < NARROW_BELOW_PX) this._narrow = true;
            else if (bodyWidth >= WIDE_FROM_PX) this._narrow = false;
        }

        // Which tab this draws, and under Skilling which skill: its slotted teas
        const running = runningActionTypeHrid();
        const tab = this._shownTab(running);
        const skilling = tab === 'skilling' ? this._shownSkill(running) : null;
        scratch.appendChild(this._tabRow(tab));
        if (tab === 'skilling') scratch.appendChild(this._skillPicker(skilling, running));

        const settings = this._renderInlineBuySettings();
        if (settings) scratch.appendChild(settings);

        // The Buy-all walk row goes here, above the sections. It reads the queues the sections
        // register while they build, so it is built after them and put back at this spot.
        const sectionsStart = scratch.childNodes.length;

        if (tab === 'skilling') {
            if (skilling) {
                try {
                    scratch.appendChild(this._skillingSection(skilling));
                } catch (error) {
                    console.error('[ConsumablesPanel] Building the skilling section failed:', error);
                }
            } else {
                scratch.appendChild(this._notice('No skills with drink slots yet. Start a skilling action first.'));
            }
        } else if (tab === 'labyrinth') {
            try {
                const lab = this._labSection();
                scratch.appendChild(lab || this._notice('No labyrinth supply data yet.'));
            } catch (error) {
                console.error('[ConsumablesPanel] Building the labyrinth section failed:', error);
            }
        } else {
            const players = this._players();

            // Before the players, because the readiness card is the pre-run
            // question and the player sections are the mid-run one — and it has to
            // draw when there are no players at all, which is exactly the lobby
            try {
                const readiness = this._readinessSection(players);
                if (readiness) scratch.appendChild(readiness);
            } catch (error) {
                console.error('[ConsumablesPanel] Building the dungeon readiness card failed:', error);
            }

            if (!players.length) {
                // Nothing measured because nothing is being fought — but what the
                // next fight will drink is already decided by the default loadout,
                // and what it will eat by the last sim. Plan from those instead of
                // shrugging, when the setting allows and either source exists.
                const idle = config.getSetting('consumables_idleLoadoutPlan') ? this._idleSection() : null;
                scratch.appendChild(
                    idle || this._notice('No consumable data yet. Fight something with food or drinks equipped.')
                );
            }

            for (const player of players) scratch.appendChild(this._playerSection(player));
        }

        const plan = this._planButton(tab);
        if (plan) scratch.appendChild(plan);

        const buyOptions = this._renderInlineBuyWalk();
        if (buyOptions) scratch.insertBefore(buyOptions, scratch.childNodes[sectionsStart] || null);

        // Not while a dropdown in the panel has focus: replacing its markup closes the open
        // list under the pointer. Every view has one now (the skill picker), and the tick
        // already stands down for the same reason; this covers the redraws that do not come
        // from the tick (stock, prices and rates arriving). The next redraw after it loses
        // focus catches up.
        const active = document.activeElement;
        const picking = !force && active?.tagName === 'SELECT' && this.bodyEl.contains(active);
        if (!picking && scratch.innerHTML !== this.bodyEl.innerHTML) {
            this.bodyEl.replaceChildren(...scratch.childNodes);
        }

        this._syncBuyWidget();
    }

    /**
     * The skills the picker offers: every skill with drink slots, and the running
     * one even when the game has stated no slots for it. Combat is its own tab.
     * @param {string|null} running - The running action type
     * @returns {string[]}
     */
    _pickerTypes(running) {
        const types = new Set(skillingActionTypes());
        if (isSkillingActionType(running)) types.add(running);
        return sortActionTypes(types);
    }

    /**
     * The tab on screen: the player's choice, else Labyrinth in a labyrinth run, Skilling while a
     * skill runs, else Combat.
     * @param {string|null} running - The running action type
     * @returns {'combat'|'labyrinth'|'skilling'}
     */
    _shownTab(running) {
        if (PANEL_TABS.some((entry) => entry.id === this._tab)) return this._tab;
        if (running === LABYRINTH_ACTION_TYPE) return 'labyrinth';
        return isSkillingActionType(running) ? 'skilling' : 'combat';
    }

    /**
     * The skill the Skilling tab draws: the pin when it is still on offer, else the running
     * skill, else the first skill with drink slots (null when there is none).
     * @param {string|null} running - The running action type
     * @returns {string|null}
     */
    _shownSkill(running) {
        const offered = this._pickerTypes(running);
        if (this._skillPin && offered.includes(this._skillPin)) return this._skillPin;
        if (isSkillingActionType(running)) return running;
        return offered[0] || null;
    }

    /**
     * Keep what a section of your own is short of, for "Plan these".
     * @param {Array<{itemHrid: string, count: number}>} rows
     * @param {number} [unrated] - Its items with no known rate, so no amount
     */
    _noteShort(rows, unrated = 0) {
        this._planShort.rows.push(...rows.map(({ itemHrid, count }) => ({ itemHrid, count })));
        this._planShort.unrated += unrated;
        this._planShort.sections += 1;
    }

    /**
     * An Iron Cow cannot buy what it is short of, so it can be handed to the Craft Planner to make.
     * @param {string} tab - The tab being drawn
     * @returns {HTMLElement|null} Null for other characters, and without the planner
     */
    _planButton(tab) {
        const planner = craftPlannerHandoff();
        if (!isIronCowCharacter() || !planner?.planStock || !planner.isAvailable()) return null;
        const box = document.createElement('div');
        Object.assign(box.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' });
        const button = document.createElement('button');
        button.dataset.planShortfalls = '1';
        styleGameButton(button, 'quiet', true);
        applyTouchTarget(button);
        if (hasCoarsePointer()) Object.assign(button.style, { minHeight: '36px', padding: '0 12px' });
        button.textContent = 'Plan these';
        button.title = 'Add what this tab says you are short of to the Craft Planner, to make it.';
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            this._planShortfalls(tab);
        });
        box.appendChild(button);
        if (this._planNote?.who === currentCharacterId() && this._planNote.tab === tab) {
            const note = this._notice(this._planNote.text);
            note.dataset.planNote = '1';
            Object.assign(note.style, { flex: '1 1 160px', minWidth: '0', overflowWrap: 'anywhere' });
            box.appendChild(note);
        }
        return box;
    }

    /**
     * Save the shortfall on screen as Craft Planner targets and bring the planner up.
     * @param {string} tab
     */
    async _planShortfalls(tab) {
        const planner = craftPlannerHandoff();
        const who = currentCharacterId();
        if (this._planBusy) return;
        const drawnFor = this._planShort.who;
        // The panel skips redraws while hidden or in use, and the planner adds what is held now to these
        this._render();
        const shown = this._planShort;
        // Drawn for another character or tab, or the planner went away since: the redraw is all
        if (drawnFor !== who || this._shownTab(runningActionTypeHrid()) !== tab || !planner?.isAvailable()) return;
        // Two rows of one item are two amounts, as the footer's total counts them
        const wanted = new Map();
        for (const { itemHrid, count } of shown.rows) wanted.set(itemHrid, (wanted.get(itemHrid) || 0) + count);
        const unrated = shown.unrated;
        const sections = shown.sections;

        const done = { added: [], raised: [], there: [], fewer: [], paused: [], unmade: [], failed: [] };
        this._planBusy = true;
        this._planNote = null;
        try {
            for (const [itemHrid, count] of wanted) {
                const result = await planner.planStock(itemHrid, count);
                // The rest of the list is the character's who pressed
                if (currentCharacterId() !== who) return;
                const name = dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop();
                if (!result) done.failed.push(name);
                else if (result.unmade) done.unmade.push(name);
                else if (result.added) done.added.push(name);
                else if (result.raised) done.raised.push(name);
                else if (result.paused) done.paused.push(name);
                else if (result.covers) done.there.push(name);
                else done.fewer.push(name);
            }
        } catch (error) {
            console.error('[ConsumablesPanel] Planning the shortfall failed:', error);
            done.failed.push('the rest');
        } finally {
            this._planBusy = false;
        }

        const parts = [];
        // The planner is named once; later sentences point back to it
        let named = false;
        const place = () => {
            const words = named ? 'there' : 'in the Craft Planner';
            named = true;
            return words;
        };
        if (done.added.length) {
            parts.push(`Added ${done.added.length} to the Craft Planner.`);
            named = true;
        }
        if (done.raised.length) parts.push(`Raised ${done.raised.length} ${place()}.`);
        if (done.there.length) parts.push(`${done.there.length} already ${place()}.`);
        if (done.fewer.length) {
            parts.push(`Planned for fewer, so change the number there: ${done.fewer.join(', ')}.`);
        }
        if (done.paused.length) parts.push(`Paused ${place()}: ${done.paused.join(', ')}.`);
        if (done.unmade.length) parts.push(`No recipe: ${done.unmade.join(', ')}.`);
        if (done.failed.length) parts.push(`Not saved, press again: ${done.failed.join(', ')}.`);
        if (!wanted.size) {
            const nothing = unrated ? 'Nothing else is short.' : 'Nothing short.';
            parts.push(sections ? nothing : 'Nothing here to plan yet.');
        }
        if (unrated) parts.push(`${unrated} left out: no use rate yet.`);
        this._planNote = { who, tab, text: parts.join(' ') };
        if ([done.added, done.raised, done.there, done.fewer, done.paused].some((list) => list.length))
            planner.open(this._planNote.text);
        // The press's answer is shown even where a focused dropdown would hold a redraw back
        this._render({ force: true });
    }

    /** A dim one-line notice for a tab with nothing to draw. */
    _notice(message) {
        const empty = document.createElement('div');
        empty.style.color = COLORS.textDim;
        empty.textContent = message;
        return empty;
    }

    /**
     * Show the panel on a tab. Opens it when closed, switches tab when open, never closes it, and
     * un-minimizes a folded panel so the press is seen.
     * @param {'combat'|'labyrinth'|'skilling'} tab
     * @param {{skill?: string}} [options] - For Skilling: the skill to show (an action type hrid), as if
     *   picked in its dropdown; ignored when the panel does not offer it
     */
    openTab(tab, { skill = null } = {}) {
        if (!PANEL_TABS.some((entry) => entry.id === tab)) return;
        this._tab = tab;
        if (tab === 'skilling' && skill && isSkillingActionType(skill)) this._skillPin = skill;
        this.show();
        if (this.minimizeCtl?.collapsed) this.minimizeCtl.setCollapsed(false);
        if (this.panel) this._render({ force: true });
    }

    /**
     * The Combat · Labyrinth · Skilling tab row.
     * @param {string} shown - The tab on screen
     * @returns {HTMLElement}
     */
    _tabRow(shown) {
        const row = document.createElement('div');
        row.dataset.tabRow = 'true';
        Object.assign(row.style, {
            display: 'flex',
            gap: '4px',
            marginBottom: '10px',
            borderBottom: `1px solid ${COLORS.border}`,
        });
        for (const { id, label } of PANEL_TABS) {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.tab = id;
            button.textContent = label;
            const active = id === shown;
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
            Object.assign(button.style, {
                background: active ? 'rgba(255,255,255,0.08)' : 'none',
                border: 'none',
                borderBottom: `2px solid ${active ? COLORS.dataAccent : 'transparent'}`,
                color: active ? COLORS.text : COLORS.textDim,
                cursor: 'pointer',
                fontFamily: 'inherit',
                fontSize: '12px',
                fontWeight: active ? 'bold' : 'normal',
                padding: '4px 10px',
            });
            button.addEventListener('click', () => {
                this._tab = id;
                this._render({ force: true });
            });
            row.appendChild(button);
        }
        return row;
    }

    /**
     * The skill picker and what is running, worded as the Buff Board's.
     * @param {string|null} shown - The skill on screen
     * @param {string|null} running - The action type being worked on
     * @returns {HTMLElement}
     */
    _skillPicker(shown, running) {
        const wrap = document.createElement('div');
        wrap.dataset.skillPicker = 'true';
        Object.assign(wrap.style, { display: 'flex', flexDirection: 'column', gap: '3px', marginBottom: '10px' });

        const pinned = this._skillPin && this._pickerTypes(running).includes(this._skillPin) ? this._skillPin : '';
        const options = [
            { value: '', label: 'Whatever I am doing' },
            ...this._pickerTypes(running).map((hrid) => ({
                value: hrid,
                label: hrid === running ? `${actionTypeLabel(hrid)} (running)` : actionTypeLabel(hrid),
            })),
        ];
        const select = this._idleSelect(
            options,
            pinned,
            'Which skill the teas below are for. "Whatever I am doing" follows the running skill, else the first skill with drink slots.',
            (value) => {
                this._skillPin = value || null;
            }
        );
        select.dataset.skillActionType = 'true';
        select.style.maxWidth = '220px';
        wrap.appendChild(select);

        const caption = document.createElement('div');
        caption.style.color = COLORS.textDim;
        caption.style.fontSize = '11px';
        caption.textContent = running
            ? `Running: ${actionTypeLabel(running)}${shown && shown !== running ? ` — showing ${actionTypeLabel(shown)}` : ''}`
            : shown
              ? `Nothing running — showing ${actionTypeLabel(shown)}`
              : 'Nothing running.';
        wrap.appendChild(caption);
        return wrap;
    }

    /**
     * A skill's slotted teas, drawn like a player's section.
     *
     * Own character only. Per-day and what-to-buy figures assume the skill runs
     * continuously, and the section says so.
     *
     * @param {string} actionTypeHrid - e.g. `/action_types/foraging`
     * @returns {HTMLElement}
     */
    _skillingSection(actionTypeHrid) {
        const view = skillingConsumables(actionTypeHrid);
        const section = document.createElement('div');
        section.dataset.skillingSection = actionTypeHrid;
        section.style.marginBottom = '12px';

        const heading = document.createElement('div');
        Object.assign(heading.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            borderBottom: `1px solid ${COLORS.border}`,
            paddingBottom: '3px',
            marginBottom: '5px',
        });
        const name = document.createElement('span');
        name.textContent = `${view.label} teas`;
        name.style.fontWeight = 'bold';
        name.style.color = COLORS.dataAccent;
        heading.appendChild(name);
        section.appendChild(heading);

        const note = (text) => {
            const element = document.createElement('div');
            element.textContent = text;
            Object.assign(element.style, { color: COLORS.textDim, padding: '3px 0' });
            return element;
        };

        if (!view.ready) {
            section.appendChild(note('Waiting for your character data to load.'));
            return section;
        }
        if (!view.forecasts.length) {
            section.appendChild(
                note(
                    `No teas are slotted for ${view.label}. Slot one on the ${view.label} action panel ` +
                        'and its stock, daily cost and shortfall will be tracked here.'
                )
            );
            return section;
        }

        // Your own buy orders netted off, as the combat and lab paths do, so the rows, Buy all and the list agree
        const orderListings = dataManager.getMarketListings?.();
        const forecasts = view.forecasts.map((entry) => withBuyOrders(entry, orderListings));
        const soonest = firstToRunOut(forecasts);
        if (soonest && !view.frozen) this._noteRunOut(soonest);
        const sides = costPerDaySides(forecasts);
        const need = refillAll(forecasts, this.target.seconds);
        const shortfall = forecasts
            .map((entry) => ({
                ...refillFor(entry, this.target.seconds),
                onOrder: entry.onOrder || 0,
                itemHrid: entry.itemHrid,
                name: entry.name,
                secondsLeft: entry.secondsLeft,
            }))
            .filter((item) => item.count > 0);
        this._registerBuyQueue(`${view.label} teas`, shortfall);
        this._noteShort(shortfall, forecasts.filter((entry) => !entry.rateKnown).length);

        const stops = document.createElement('span');
        stops.style.marginLeft = 'auto';
        const unknownRates = forecasts.filter((entry) => !entry.rateKnown).length;
        if (view.frozen) {
            // A skill that is not running consumes nothing, and its timers do not move
            stops.textContent = `not running — frozen, ${formatWithSeparator(view.held)} held`;
            stops.style.color = COLORS.textDim;
        } else if (soonest) {
            stops.textContent = unknownRates
                ? `known: stops in ${shortDuration(soonest.secondsLeft)} · ${soonest.name} · ${unknownRates} rate unknown`
                : `stops in ${shortDuration(soonest.secondsLeft)} · ${soonest.name}`;
            stops.style.color = unknownRates
                ? COLORS.textDim
                : soonest.secondsLeft < this.target.seconds
                  ? ROW_COLORS.bad
                  : ROW_COLORS.good;
        } else {
            stops.textContent = `rate unknown for ${unknownRates} item${unknownRates === 1 ? '' : 's'}`;
            stops.style.color = COLORS.textDim;
        }
        heading.appendChild(stops);

        section.appendChild(
            note(
                `Drink concentration ${(view.concentration * 100).toFixed(1).replace(/\.0$/, '')}%` +
                    (view.concentrationSource === 'character' ? '' : ` (from ${view.label} gear)`) +
                    `. Per-day and Buy figures assume ${view.label} runs continuously` +
                    (view.frozen ? `; it is not running, so "Lasts" counts ${view.label} time, not clock time.` : '.')
            )
        );

        section.appendChild(this._columnHeadings());
        for (const entry of forecasts) section.appendChild(this._entryRow(entry, entry === soonest));
        section.appendChild(this._footer(sides, need, shortfall));
        return section;
    }

    /**
     * The idle plan: the default combat loadout's consumables, rated without a
     * fight. Drinks are arithmetic — buff duration against drink concentration
     * needs no observing — and food takes the last sim's measured per-hour use
     * for whatever zone was simmed (said in the heading), since food has no
     * rate outside a fight or a sim. Food with no sim on record still lists,
     * held and priced, with its rate honestly blank.
     *
     * @returns {HTMLElement|null} Null when no combat loadout exists
     */
    _idleSection() {
        const bridge = window.Toolasha?.Combat?.loadoutSnapshot;
        const snapshots = bridge?.getAllSnapshots?.() || [];
        // "All Skills" loadouts are skilling only; combat has its own default
        const combat = snapshots.filter((snap) => snap.actionTypeHrid === '/action_types/combat');
        combat.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (a.ordinal || 0) - (b.ordinal || 0));
        if (!combat.length) return null;
        // The pinned loadout when it still exists, the default otherwise
        const loadout = combat.find((snap) => snap.name === this._idleLoadoutName) || combat[0];

        const sim = this._idleRates();
        const itemMap = dataManager.getInitClientData?.()?.itemDetailMap;
        const inventory = dataManager.getInventory?.();
        const concentration = this._idleConcentration(loadout);
        const simPerDay = (hrid) => {
            const perHour = sim?.perHour?.[hrid];
            return Number.isFinite(perHour) && perHour >= 0 ? perHour * 24 : null;
        };

        const entries = [];
        for (const slot of loadout.drinks || []) {
            if (!slot?.itemHrid) continue;
            const duration = itemMap?.[slot.itemHrid]?.consumableDetail?.buffs?.[0]?.duration;
            const perDay = drinkRatePerDay(duration, concentration) ?? simPerDay(slot.itemHrid);
            entries.push({ itemHrid: slot.itemHrid, perDay, isFood: false });
        }
        for (const slot of loadout.food || []) {
            if (!slot?.itemHrid) continue;
            entries.push({ itemHrid: slot.itemHrid, perDay: simPerDay(slot.itemHrid), isFood: true });
        }
        const section = document.createElement('div');
        section.style.marginBottom = '12px';
        const heading = document.createElement('div');
        Object.assign(heading.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            borderBottom: `1px solid ${COLORS.border}`,
            paddingBottom: '3px',
            marginBottom: '5px',
        });
        const name = document.createElement('span');
        name.textContent = 'Idle plan';
        name.style.fontWeight = 'bold';
        name.style.color = COLORS.accent;

        // Which loadout to plan for, and which simmed zone rates its food —
        // both pinned, so the plan compares against the fight you intend
        // rather than whatever happened to be simmed or equipped last
        const loadoutPick = this._idleSelect(
            combat.map((snap) => ({ value: snap.name, label: snap.isDefault ? `${snap.name} ★` : snap.name })),
            loadout.name,
            'Which combat loadout the idle plan is drawn from.',
            (value) => this.pinIdleLoadout(value)
        );
        const zonePick = this._idleSelect(
            this._zoneOptions(),
            this._idleZoneKey || 'last',
            'Which simmed zone rates the food. Drinks are arithmetic and need no sim.',
            (value) => this.pinIdleZone(value)
        );

        const source = document.createElement('span');
        source.style.marginLeft = 'auto';
        source.style.color = COLORS.textDim;
        const unratedFood = entries.filter((entry) => entry.isFood && entry.perDay === null).length;
        source.textContent =
            entries.length === 0
                ? ''
                : sim && unratedFood
                  ? `food rate unavailable for ${unratedFood} item${unratedFood === 1 ? '' : 's'} — sim this loadout to rate it`
                  : sim
                    ? `food rated from sim (${this._zoneLabel(sim)})`
                    : this._idleZoneKey && this._idleZoneKey !== 'last'
                      ? 'pinned zone unsimmed — run a sim there to rate food'
                      : 'food unrated — run a sim to rate it';

        const listings = dataManager.getMarketListings?.();
        const forecasts = entries.map(({ itemHrid, perDay }) => {
            const prices = getItemPrices(itemHrid);
            const configured = configuredBuyPrice(itemHrid);
            return withBuyOrders(
                forecast(
                    {
                        itemHrid,
                        itemName: dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop(),
                        inventoryAmount: heldInInventory(inventory, itemHrid),
                        consumptionRate: perDay === null ? null : perDay / 86400,
                        consumedPerDay: perDay === null ? null : Math.ceil(perDay),
                        // The top ask, as the combat and skilling rows carry it: without it the Buy cell
                        // weighs an order against no ask at all and reads every book as having nothing for sale
                        pricePerItem: Number(prices?.ask) > 0 ? Number(prices.ask) : null,
                        // What the refill costs on the player's Buy side, as those rows have it
                        priceValue: configured.price,
                        priceEstimated: configured.estimated,
                    },
                    prices
                ),
                listings
            );
        });
        const shortfall = forecasts
            .map((entry) => ({
                ...refillFor(entry, this.target.seconds),
                onOrder: entry.onOrder || 0,
                itemHrid: entry.itemHrid,
                secondsLeft: entry.secondsLeft,
            }))
            .filter((item) => item.count > 0);
        this._registerBuyQueue('Idle plan', shortfall);
        this._noteShort(shortfall, forecasts.filter((entry) => !entry.rateKnown).length);

        heading.append(name, loadoutPick, zonePick, source);
        section.appendChild(heading);
        if (!forecasts.length) {
            const empty = document.createElement('div');
            empty.style.color = COLORS.textDim;
            empty.style.padding = '3px 0';
            empty.textContent = 'No food or drinks in this loadout.';
            section.appendChild(empty);
            return section;
        }

        section.appendChild(this._columnHeadings());

        for (const entry of forecasts) {
            section.appendChild(this._entryRow(entry, false));
        }
        return section;
    }

    /**
     * The rates the idle plan's food is judged by: the pinned zone's sim when
     * one is pinned and has been simmed, the latest sim otherwise. A pinned
     * zone that has never been simmed rates nothing — silently borrowing
     * another zone's appetite would defeat the pin.
     * @returns {Object|null} A `{zoneHrid, difficultyTier, savedAt, perHour}` record
     */
    _idleRates() {
        const key = this._idleZoneKey;
        if (key && key !== 'last') return this._simRatesByZone?.[key] || null;
        return this._simRates || null;
    }

    /**
     * The zones there are sim rates for, newest first, behind "Last sim".
     * @returns {Array<{value: string, label: string}>}
     */
    _zoneOptions() {
        const byZone = this._simRatesByZone || {};
        const options = [{ value: 'last', label: 'Last sim' }];
        const keys = Object.keys(byZone).sort((a, b) => (byZone[b]?.savedAt || 0) - (byZone[a]?.savedAt || 0));
        for (const key of keys) {
            options.push({ value: key, label: this._zoneLabel(byZone[key]) });
        }
        // A pinned zone whose record was cleared still lists, so the pin is
        // visible rather than silently reverting the dropdown to Last sim
        if (this._idleZoneKey && this._idleZoneKey !== 'last' && !byZone[this._idleZoneKey]) {
            options.push({
                value: this._idleZoneKey,
                label: `${this._idleZoneKey.split('|')[0].split('/').pop()} (unsimmed)`,
            });
        }
        return options;
    }

    /**
     * "Zone name · T2" for a rates record.
     * @param {Object} rates - A `{zoneHrid, difficultyTier}` record
     * @returns {string}
     */
    _zoneLabel(rates) {
        const zoneName =
            dataManager.getInitClientData?.()?.actionDetailMap?.[rates?.zoneHrid]?.name ||
            rates?.zoneHrid?.split('/')?.pop() ||
            'unknown zone';
        const tier = Number(rates?.difficultyTier) || 0;
        return tier > 0 ? `${zoneName} · T${tier}` : zoneName;
    }

    /**
     * A heading-sized dropdown, styled like the runs button.
     * @param {Array<{value: string, label: string}>} options - What to offer
     * @param {string} selected - The current value
     * @param {string} title - Hover text
     * @param {Function} onChange - Given the new value; the panel re-renders after
     * @returns {HTMLSelectElement}
     */
    _idleSelect(options, selected, title, onChange) {
        const select = document.createElement('select');
        select.classList.add('toolasha-select');
        Object.assign(select.style, {
            background: 'rgba(255, 255, 255, 0.07)',
            border: `1px solid ${COLORS.border}`,
            borderRadius: '3px',
            color: COLORS.text,
            cursor: 'pointer',
            fontSize: '11px',
            padding: '1px 4px',
            maxWidth: '140px',
        });
        select.title = title;
        for (const { value, label } of options) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            // The game's dark theme does not reach native dropdown lists
            option.style.background = GAME_COLORS.inputBackground;
            option.style.color = COLORS.text;
            select.appendChild(option);
        }
        select.value = selected;
        select.addEventListener('click', (event) => event.stopPropagation());
        select.addEventListener('change', () => {
            onChange(select.value);
            // The select still has focus here, and this is the redraw it asked for
            this._render({ force: true });
        });
        return select;
    }

    /** Drink concentration off the chosen loadout's resolved gear */
    _idleConcentration(snapshot) {
        try {
            const bridge = window.Toolasha?.Combat?.loadoutSnapshot;
            const resolvedEquipment = bridge?.resolveEquipment?.(snapshot);
            if (!Array.isArray(resolvedEquipment)) return 0;

            const equipment = new Map(resolvedEquipment.map((item) => [item.itemLocationHrid, item]));
            return getDrinkConcentration(equipment, dataManager.getInitClientData?.()?.itemDetailMap) || 0;
        } catch {
            return 0;
        }
    }

    /** How many runs the labyrinth section is measured against */
    get labRuns() {
        return this._labRuns || 5;
    }

    /** Cycle the run target and remember it, the way the duration target works */
    _cycleLabRuns() {
        const steps = [1, 3, 5, 10, 25];
        this._labRuns = steps[(steps.indexOf(this.labRuns) + 1) % steps.length];
        // Immediate: readLabStockTarget reads this from storage, and a debounced write
        // would hand a press in the next 3 s the old target
        storage.set('consumablesLabRuns', this._labRuns, 'settings', true).catch(() => {});
        this._render();
    }

    /**
     * What one labyrinth run consumes, planned as full consumption.
     *
     * Per the game's own model: a run takes in up to its capacity of torches,
     * shrouds and beacons (base 100/4/5, raised by the capacity upgrades — the
     * capacities are settings, since the upgrade levels are not in any payload
     * this reads), plus exactly one crate per crate slot picked now. Planned as
     * fully spent, which is the ceiling a restock should be sized for.
     *
     * @returns {Array<{itemHrid: string, perRun: number}>} Empty when the game
     *   data needed to name the items is not up yet
     */
    _labNeedsPerRun() {
        const itemMap = dataManager.getInitClientData?.()?.itemDetailMap;
        if (!itemMap) return [];
        const hrids = resolveSupplyHrids(itemMap);
        const inventory = dataManager.getInventory?.();
        const counts = readSupplyCounts(inventory, hrids);
        const lab = dataManager.characterData?.characterLabyrinth || dataManager.characterData?.labyrinth;

        // The server states the final capacities outright on characterInfo
        // (labyrinthTorchCap and friends, upgrades already applied) — nothing
        // to configure. The base caps stand in only for the moment before the
        // payload arrives.
        const info = dataManager.characterData?.characterInfo;
        const basis = config.getSettingValue('consumables_labPerRunBasis', 'measured') || 'measured';
        const needs = [];
        for (const kind of SUPPLY_KINDS) {
            const capacity = labCapacity(info, kind);
            if (!(capacity > 0)) continue;
            // The tier picked on the entry screen is the only one the next run takes. With no pick, the last
            // run's, then what is held, then the basic tier stand in
            const picked = pickedSupplyHrid(dataManager.characterData?.characterSetting, kind, hrids);
            const hrid = picked || lab?.[`${kind}ItemHrid`] || bestOwnedTier(counts, kind, hrids) || hrids[kind][0];
            // What recent runs actually spent beats the capacity, which is
            // only what a run *can* spend: a rushed run, a preserving torch
            // tier, a run that stops short - all of it is in the record and
            // none of it is in the cap. The cap stands until a run has said
            const { perRun, observedRuns } = labPerRunNeed(kind, capacity, this._ledgerRuns, basis);
            const nonePicked = isNonePicked(dataManager.characterData?.characterSetting, kind);
            needs.push({ itemHrid: hrid, perRun, kind, basis, observedRuns, capacity, nonePicked });
        }
        // One crate per picked slot per run. Sized for the runs still to come, so from the crates picked now: the
        // last run's record keeps the crates it was entered with, and would size next week's stock from them
        const picked = labyrinthPickedCrates(dataManager.characterData);
        for (const itemHrid of [picked.tea, picked.coffee, picked.food]) {
            if (itemHrid) needs.push({ itemHrid, perRun: 1 });
        }
        return needs;
    }

    /**
     * The Labyrinth block: what X runs consume, against what the bag holds.
     *
     * Same columns as the combat rows, re-read for runs: Per day becomes per
     * run, Lasts becomes how many whole runs the held pile covers, and the Buy
     * link makes the same order-or-instant judgement every other Buy link does.
     *
     * @returns {HTMLElement|null} Null when nothing names the lab's items yet
     */
    _labSection() {
        const needs = this._labNeedsPerRun();
        if (!needs.length) return null;

        const section = document.createElement('div');
        section.style.marginBottom = '12px';

        const heading = document.createElement('div');
        Object.assign(heading.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            borderBottom: `1px solid ${COLORS.border}`,
            paddingBottom: '3px',
            marginBottom: '5px',
        });
        const name = document.createElement('span');
        name.textContent = 'Labyrinth';
        name.style.fontWeight = 'bold';
        name.style.color = COLORS.accent;

        const runsBtn = document.createElement('button');
        styleGameButton(runsBtn, 'quiet', true);
        runsBtn.textContent = `${this.labRuns} run${this.labRuns === 1 ? '' : 's'}`;
        runsBtn.title =
            'How many runs to stock for, at full consumption: the whole torch/shroud/beacon capacity and one ' +
            'crate per slot, every run. Capacities are read from the game itself, upgrades included.';
        runsBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this._cycleLabRuns();
        });

        // Which figure a run is planned at — the measured average, or the cap.
        // A pill rather than a settings trip, because the difference is the
        // whole question the block answers
        const basis = config.getSettingValue('consumables_labPerRunBasis', 'measured') || 'measured';
        const basisBtn = document.createElement('button');
        styleGameButton(basisBtn, 'quiet', true);
        basisBtn.textContent = basis === 'capacity' ? 'full capacity' : 'measured';
        basisBtn.title =
            basis === 'capacity'
                ? 'Planned at the whole torch/shroud/beacon capacity every run. Click for the measured average instead.'
                : 'Planned at the average your recorded runs actually spent (runs watched from the door only). ' +
                  'Click to plan at full capacity every run instead.';
        basisBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            config.setSetting('consumables_labPerRunBasis', basis === 'capacity' ? 'measured' : 'capacity');
            this._render();
        });
        const inventory = dataManager.getInventory?.() || [];
        const listings = dataManager.getMarketListings?.();
        const runs = this.labRuns;

        // The walkable shortfall: every item short for the run target, in row order
        const queue = needs
            .map(({ itemHrid, perRun }) => {
                // The same own-order deductions as the row, so Buy all and the footer agree with it
                const orders = ownBuyOrders(listings, itemHrid);
                return {
                    itemHrid,
                    onOrder: orders.open,
                    count: labShortfall(
                        perRun,
                        runs,
                        heldInInventory(inventory, itemHrid) + orders.unclaimed + orders.open
                    ),
                };
            })
            .filter((q) => q.count > 0);
        this._registerBuyQueue('Labyrinth', queue);
        this._noteShort(queue);
        heading.append(name, runsBtn, basisBtn);
        section.appendChild(heading);

        for (const need of needs) {
            section.appendChild(this._labRow(need.itemHrid, need.perRun, runs, inventory, need));
            if (need.nonePicked) {
                const note = document.createElement('div');
                note.textContent = `${need.kind}: none picked for the next run`;
                note.style.color = ROW_COLORS.bad;
                section.appendChild(note);
            }
        }

        // The whole lab restock in one gesture, exactly like the consumables
        // footer above it - the per-row buys were the only option here, and a
        // restock of four supplies meant four trips back to this panel
        if (queue.length) {
            let labCost = 0;
            let labUnpriced = 0;
            const labItems = queue.map(({ itemHrid, count, onOrder }) => {
                const ask = Number(getItemPrices(itemHrid)?.ask);
                if (ask > 0) labCost += ask * count;
                else labUnpriced += 1;
                return {
                    itemHrid,
                    count,
                    onOrder,
                    name: dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop(),
                };
            });
            const labTotal = queue.reduce((sum, q) => sum + q.count, 0);

            const buyLine = document.createElement('div');
            Object.assign(buyLine.style, { textAlign: 'right', padding: '3px 0 1px', fontWeight: 'bold' });
            const buyAll = document.createElement('span');
            buyAll.textContent = `Buy all ${formatLargeNumber(labTotal)} · ${formatRestockCost(labCost, labUnpriced)}`;
            Object.assign(buyAll.style, {
                color: ROW_COLORS.gold,
                cursor: 'pointer',
                textDecoration: 'underline dotted',
                whiteSpace: 'nowrap',
            });
            buyAll.title =
                'Open the marketplace with a tab per item, each showing what is missing.' +
                (labUnpriced
                    ? `
${labUnpriced} item(s) could not be priced and are not in this total.`
                    : '');
            buyAll.addEventListener('click', (event) => {
                event.stopPropagation();
                this._openShoppingList(labItems);
            });
            buyLine.appendChild(buyAll);
            section.appendChild(buyLine);
        }

        // What recent runs actually left unspent, and what each rush-for-exit
        // floor would cost against the torch capacity — the two readings that
        // together answer "could the rush floor come down?" Only measured runs:
        // a run closed by inference on its door sighting, or banked twice off a
        // post-run re-send, "left over" everything it carried in
        const ledger = measuredRuns(this._ledgerRuns).slice(0, 5);
        if (ledger.length) {
            const line = document.createElement('div');
            line.style.cssText =
                'margin-top:3px; font-size:0.9em; display:flex; align-items:center; flex-wrap:wrap; gap:4px 6px;';
            line.style.color = COLORS.textDim;
            const lead = document.createElement('span');
            lead.textContent = `Left over after the last ${ledger.length} run${ledger.length === 1 ? '' : 's'} (newest first):`;
            line.appendChild(lead);

            // The game's own icon for each supply — the tier the newest run
            // carried, else whatever the row above names
            const hridFor = (kind) =>
                ledger.find((run) => run.itemHrids?.[kind])?.itemHrids?.[kind] ||
                needs.find((need) => need.kind === kind)?.itemHrid ||
                null;
            for (const kind of SUPPLY_KINDS) {
                const values = ledger.map((run) => run.left?.[kind]).filter((n) => Number.isFinite(n));
                if (!values.length) continue;
                const chip = document.createElement('span');
                chip.style.cssText = 'display:inline-flex; align-items:center; gap:3px;';
                const hrid = hridFor(kind);
                if (hrid) chip.appendChild(itemIcon(hrid, 16));
                const nums = document.createElement('span');
                nums.textContent = values.join(', ');
                chip.appendChild(nums);
                chip.title = `${kind.charAt(0).toUpperCase() + kind.slice(1)}es left at the end of each run watched from the door to the end, newest first`;
                if (kind === 'beacon')
                    chip.title = 'Beacons left at the end of each run watched from the door to the end, newest first';
                line.appendChild(chip);
            }

            const info = dataManager.characterData?.characterInfo;
            const deepest = Math.max(
                Number(info?.labyrinthHighestFloor) || 0,
                ...ledger.map((run) => Number(run.floor) || 0)
            );
            const torchCap = Number(info?.labyrinthTorchCap) || 0;
            if (deepest > 0 && torchCap > 0) {
                const torchHrid = hridFor('torch');
                const keep = torchHrid ? preserveChance(torchHrid) : 0;
                const table = rushFloorTable(deepest, torchCap, keep)
                    .map(
                        (row) => `rush ≤${row.rushFloor}: ~${row.torches} torches${row.fits ? '' : ' — over capacity'}`
                    )
                    .join('\n');
                const preserveNote =
                    keep > 0 ? ` Your torch preserves ${Math.round(keep * 100)}% of uses, which is taken off.` : '';
                const used = observedUse(ledger, 'torch');
                const observedNote = used.length
                    ? `\n\nObserved — torches actually spent in the last ${used.length} run${used.length === 1 ? '' : 's'}, newest first: ${used.join(', ')}. That is the real figure (your actual rush floor, rooms entered and preserves); the table is the full-clear estimate.`
                    : '';
                line.title =
                    `Torches a run to floor ${deepest} costs, one per room entered (grid math from the game ` +
                    `guide: 4×4 on floor 1, +1 per floor to 8×8; rushed floors cross the shortest path, the ` +
                    `rest are fully cleared — a room skipped on a cleared floor is not modelled).${preserveNote} ` +
                    `Against your ${torchCap} capacity:\n${table}${observedNote}`;
                line.style.textDecoration = 'underline dotted';
            }
            section.appendChild(line);
        }

        const verdict = this._rushFloorVerdictLine();
        if (verdict) section.appendChild(verdict);

        const trend = this._labTrendLines(needs);
        for (const el of trend) section.appendChild(el);
        return section;
    }

    /**
     * The rush-floor question, decided rather than left as two readings.
     *
     * The block above draws what the runs left over and what each candidate rush
     * floor would cost; the pool card elsewhere draws how close the losses are.
     * Neither answers "should the rush floor come down" on its own, and a reader
     * holding both still has to combine them. This is the combination —
     * `labyrinth-rush-floor-verdict.js` holds every rule, including the three
     * refusals, so this method only supplies the data and paints the result.
     *
     * The loadout snapshot bridge exposes readiness and the clear-rate singleton
     * owns the current fingerprint method. Read the method through its instance
     * so its `this` binding stays intact; when either bridge is unavailable, the
     * verdict refuses current-build advice while keeping the burn summary above.
     *
     * @returns {HTMLElement|null} The line, or null when there is nothing to read
     * @private
     */
    _rushFloorVerdictLine() {
        try {
            const runs = this._ledgerRuns || [];
            const attempts = this._labFightAttempts;
            // The read has not landed yet (or has never been started), or the
            // pool in hand belongs to a character the panel has since left:
            // kick a read off and say nothing this draw rather than refusing on
            // absence. `_refreshStoredReadings()` re-reads everything else the
            // lab section draws on a switch but not this pool, so without the
            // owner check the verdict went on judging the arriving character's
            // ledger against the departing character's fights.
            if (!Array.isArray(attempts) || this._labFightAttemptsOwner !== currentCharacterId()) {
                this._loadLabFightAttempts();
                return null;
            }
            if (!attempts.length && !runs.length) return null;

            const torchCap = Number(dataManager.characterData?.characterInfo?.labyrinthTorchCap) || 0;
            const combat = window.Toolasha?.Combat;
            const snapshotsReady = combat?.loadoutSnapshot?.snapshotsReady === true;
            const clearRate = combat?.labyrinthClearRate;
            const currentFingerprint =
                snapshotsReady && typeof clearRate?._snapshotContentFingerprint === 'function'
                    ? clearRate._snapshotContentFingerprint()
                    : null;
            const rules = labyrinthRulesNow(dataManager.getInitClientData?.());
            const result = rushFloorVerdict({ attempts, runs, torchCap, currentFingerprint, snapshotsReady, rules });

            const line = document.createElement('div');
            line.style.cssText = 'margin-top:3px; font-size:0.9em;';
            line.style.color =
                result.verdict === 'supported'
                    ? ROW_COLORS.good
                    : result.verdict === 'refused'
                      ? COLORS.textDim
                      : ROW_COLORS.gold;
            line.textContent = `Rush floor: ${result.text}`;
            line.title =
                'Two readings folded into one: the median share of the monster left standing when a fight is ' +
                'lost, and the torches a trusted run actually spends against your capacity.\n' +
                'Only fights on your current build (loadouts, worn gear, combat levels, abilities, house rooms) ' +
                'are judged. Older fights are kept.\n' +
                (result.otherRules ? `${result.otherRules}.\n` : '') +
                'It says whether the two measurements point the same way. Moving the rush floor is still yours.';
            return line;
        } catch (error) {
            console.error('[ConsumablesPanel] Building the rush-floor verdict failed:', error);
            return null;
        }
    }

    /**
     * Read the recorded fight pool once, the way the ledger is read.
     *
     * The recorder is a websocket-fed singleton in the combat bundle; reading
     * its storage record is one get, which is what the ledger above already
     * does for the same reason. The shape helper is a pure util rather than the
     * recorder itself, so this does not pull the combat bundle in behind it.
     * @returns {Promise<void>}
     * @private
     */
    async _loadLabFightAttempts() {
        if (this._labFightAttemptsLoading) return;
        this._labFightAttemptsLoading = true;
        // Whose pool this read is for, decided before the await: `readScoped`
        // builds its key now, and adopting the answer under whoever is current
        // when it lands would file one character's fights under another
        const owner = currentCharacterId();
        try {
            const stored = await readScoped('labyrinthFightRecorder', 'labyrinth', []);
            if (currentCharacterId() !== owner) return;
            // `{ clearedAt, entries }` since the pool's Reset had to survive a
            // sync pull; still a bare array on anything written before that.
            //
            // These entries are RAW: this bypasses the recorder's `readStored`,
            // so `replayBuildId` is unresolved and `replayInputs` is absent on
            // every fight that shares a build. Safe only because nothing here
            // reads past `fingerprint`. Anything that needs a fight's build
            // must go through the recorder instead of widening this read.
            this._labFightAttempts = entriesOf(stored);
            this._labFightAttemptsOwner = owner;
        } catch (error) {
            console.error('[ConsumablesPanel] Reading the labyrinth fight pool failed:', error);
            if (currentCharacterId() !== owner) return;
            this._labFightAttempts = [];
            this._labFightAttemptsOwner = owner;
        } finally {
            this._labFightAttemptsLoading = false;
        }
    }

    /**
     * What the whole ledger says, rather than what the last five runs said.
     *
     * The block above plans from the newest five, which is the right window for
     * "how much do I need next run". These two lines answer the other question
     * — is the burn drifting — and for that the five newest are far too short a
     * lever: the ledger keeps thirty, and thirty is what a trend wants.
     *
     * Both lines read only runs watched from the door, for the reason
     * `observedUse` sets out: a run joined mid-way reports a floor rather than
     * a measurement, and averaging those in is how a 350-torch run comes out as
     * 106. That is also why the count of trusted runs is stated rather than the
     * count of runs — an average over three of thirty must not read as thirty.
     *
     * The torch line is normalised per deepest floor. Raw torch spend is not
     * comparable run to run: a run that stopped on floor 3 and one that reached
     * floor 7 spent very different amounts for the same play, and only the
     * per-floor figure takes the run's length back out.
     *
     * @param {Array<Object>} needs - The rows above, for their item hrids
     * @returns {HTMLElement[]} Nothing at all when no trusted run has landed yet
     */
    _labTrendLines(needs) {
        const runs = this._ledgerRuns || [];
        if (!runs.length) return [];

        const out = [];
        const dim = (el) => {
            el.style.cssText = 'margin-top:3px; font-size:0.9em; display:flex; align-items:center; gap:4px 6px;';
            el.style.color = COLORS.textDim;
            el.style.flexWrap = 'wrap';
            return el;
        };
        const hridFor = (kind) =>
            runs.find((run) => run.itemHrids?.[kind])?.itemHrids?.[kind] ||
            needs.find((need) => need.kind === kind)?.itemHrid ||
            null;

        // Per-supply burn across every trusted run the ledger holds
        const burnLine = dim(document.createElement('div'));
        const lead = document.createElement('span');
        lead.textContent = 'Burn per run:';
        burnLine.appendChild(lead);
        let anyBurn = false;
        for (const kind of SUPPLY_KINDS) {
            const summary = burnSummary(runs, kind);
            if (!summary) continue;
            anyBurn = true;
            const chip = document.createElement('span');
            chip.style.cssText = 'display:inline-flex; align-items:center; gap:3px;';
            const hrid = hridFor(kind);
            if (hrid) chip.appendChild(itemIcon(hrid, 16));
            const text = document.createElement('span');
            const spread = summary.min === summary.max ? '' : ` (${summary.min}–${summary.max})`;
            text.textContent = `${summary.average.toFixed(summary.average < 10 ? 1 : 0)}${spread}`;
            chip.appendChild(text);
            chip.title =
                `${kind.charAt(0).toUpperCase()}${kind.slice(1)}: ${summary.total} spent across ` +
                `${summary.runs} run${summary.runs === 1 ? '' : 's'} watched from the door, ` +
                `averaging ${summary.average.toFixed(2)} per run (lowest ${summary.min}, highest ${summary.max}). ` +
                'Runs joined part-way through are left out — their start is only where they were first seen, ' +
                'so what they report is a floor rather than a measurement.';
            burnLine.appendChild(chip);
        }
        if (anyBurn) out.push(burnLine);

        // Torches per floor, so a short run and a deep one can be compared
        const perFloor = torchesPerFloor(runs);
        if (perFloor.length) {
            // The ledger is newest first; a trend reads left to right in time
            const oldestFirst = [...perFloor].reverse();
            const values = oldestFirst.map((entry) => entry.perFloor);
            const average = values.reduce((sum, n) => sum + n, 0) / values.length;
            const trendLine = dim(document.createElement('div'));
            const label = document.createElement('span');
            label.textContent = 'Torches per floor:';
            trendLine.appendChild(label);

            const figure = document.createElement('span');
            figure.textContent = average.toFixed(1);
            trendLine.appendChild(figure);

            // Two points are two points, not a shape; a single bar is noise
            const spark = sparkText(values);
            if (values.length >= 3) {
                const bars = document.createElement('span');
                bars.textContent = spark;
                bars.style.cssText = 'letter-spacing:1px; font-family:monospace;';
                trendLine.appendChild(bars);
            } else {
                const thin = document.createElement('span');
                thin.textContent = `— ${values.length} run${values.length === 1 ? '' : 's'} so far`;
                trendLine.appendChild(thin);
            }

            trendLine.title =
                `Torches spent divided by the deepest floor reached, for each of the ${values.length} ` +
                `run${values.length === 1 ? '' : 's'} watched from the door, oldest on the left. ` +
                'Dividing by the floor is what makes a short run and a deep one comparable. ' +
                `Average ${average.toFixed(2)} per floor; the runs read ` +
                `${oldestFirst.map((entry) => `${entry.torches}/F${entry.floor}`).join(', ')}.`;
            trendLine.style.textDecoration = 'underline dotted';
            out.push(trendLine);
        }

        out.push(this._floorShroudLine(runs, dim));
        out.push(this._beaconPayoffBlock(runs));

        return out;
    }

    /**
     * Whether the expected-value calculator, which prices labyrinth loot, is still coming up. Starts it when nothing
     * else has: its own entry is gated by a tooltip setting. A start that came to nothing is not "loading", and is
     * tried again on a later draw.
     * @returns {boolean}
     */
    _labPricesLoading() {
        const calculator = expectedValueCalculator();
        if (!calculator) return this._featuresStarting();
        if (calculator.isInitialized) return false;
        if (!this._evStarting) {
            this._evStarting = true;
            this._startLabPrices(calculator);
        }
        return !this._evFailed;
    }

    /** @param {Object} calculator - The expected-value calculator, not initialized yet */
    async _startLabPrices(calculator) {
        try {
            await calculator.initialize?.();
        } catch (error) {
            console.error('[ConsumablesPanel] Expected-value start failed:', error);
        }
        this._evStarting = false;
        this._evFailed = !calculator.isInitialized;
    }

    /** @returns {boolean} Whether Toolasha's features are still being started, so one that is not up says nothing yet */
    _featuresStarting() {
        return window.Toolasha?.Core?.featureRegistry?.isStartupComplete?.() === false;
    }

    /**
     * Why no floor's loot is being recorded in this page, or null when it is (or may still start to be).
     * @returns {string|null}
     */
    _ledgerNotRecording() {
        if (!config.getSetting('labyrinthRunLedger')) {
            return (
                'Loot per floor is not being recorded: the run ledger is switched off. Turn on "record what each run ' +
                'leaves unspent" in settings and reload.'
            );
        }
        // The combat bundle's own ledger: an import here would be a second copy that never records
        if (window.Toolasha?.Combat?.labyrinthRunLedger?.isRecording?.() || this._featuresStarting()) return null;
        return (
            'Loot per floor is not being recorded: the run ledger is switched on but not recording yet. ' +
            'Reload the page.'
        );
    }

    /**
     * A run's ending reached the ledger in storage: read it again under an open panel.
     * @param {{key: string}} recorded - The storage key it was written under
     * @returns {Promise<void>|undefined}
     */
    onRunRecorded({ key } = {}) {
        if (!this.panel || key !== characterKey('labyrinthRunLedger')) return undefined;
        return this._refreshStoredReadings();
    }

    /**
     * Whether extra beacons on a floor paid for themselves, one sentence per band of floors, with the figures behind
     * them under a Details press (nothing here is only on hover). The rules are in labyrinth-beacon-payoff.js.
     * @param {Array<Object>} runs - Ledger records
     * @returns {HTMLElement}
     */
    _beaconPayoffBlock(runs) {
        const memo = new Map();
        let estimated = false;
        const once = (itemHrid, read) => {
            if (!memo.has(itemHrid)) memo.set(itemHrid, read(itemHrid));
            return memo.get(itemHrid);
        };
        const { bands, leftOut, recorded } = beaconPayoff(runs, {
            isLoading: () => this._labPricesLoading(),
            lootPrice: (hrid) =>
                once(hrid, (id) => {
                    const calculator = expectedValueCalculator();
                    return calculator?.isInitialized ? lootPriceFrom(id, calculator) : null;
                }),
            // An Iron Cow cannot buy them back, and the figures it has here are what one sells or coinifies for
            supplyPrice: isIronCowCharacter()
                ? null
                : (hrid) =>
                      once(hrid, (id) => {
                          const prices = getItemPrices(id);
                          const ask = Number(prices?.ask);
                          if (prices?.askEstimated) estimated = true;
                          return ask > 0 ? ask : null;
                      }),
        });
        if ([...memo.values()].some((price) => price?.estimated)) estimated = true;

        const block = document.createElement('div');
        block.className = 'mwi-lab-beacon-payoff';
        block.style.cssText = 'margin-top:3px; font-size:0.9em; overflow-wrap:anywhere;';
        block.style.color = COLORS.textDim;
        const line = (text, color = null) => {
            const el = document.createElement('div');
            el.textContent = text;
            if (color) el.style.color = color;
            block.appendChild(el);
            return el;
        };

        const head = line('Do extra beacons pay? ');
        const notRecording = this._ledgerNotRecording();
        if (!recorded) {
            head.append(
                notRecording ||
                    `Nothing recorded yet. It needs ${MIN_PAYOFF_RUNS} runs with each of two beacon counts on the ` +
                        'same floors, watched from the first room to the way down.'
            );
            return block;
        }
        const toggle = document.createElement('button');
        styleGameButton(toggle, 'quiet', true);
        toggle.textContent = this._beaconDetails ? 'Hide details' : 'Details';
        toggle.setAttribute('aria-expanded', String(Boolean(this._beaconDetails)));
        toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            this._beaconDetails = !this._beaconDetails;
            this._render();
        });
        head.appendChild(toggle);

        const gold = (n) => formatLargeNumber(Math.round(n));
        const tones = { good: ROW_COLORS.good, dim: null };
        if (notRecording) line(notRecording);
        const same = [];
        for (const band of bands) {
            if (band.status === 'same') {
                same.push(bandName(band));
                continue;
            }
            const { text, tone } = payoffSentence(band, gold);
            line(text, tones[tone]);
            if (this._beaconDetails) for (const detail of this._beaconBandDetails(band, gold)) line(`· ${detail}`);
        }
        if (same.length)
            line(`${same.join('; ')}: only one starting beacon count used on each floor so far, nothing to compare.`);

        if (estimated) line('Some of these prices are estimates, not listings.');

        if (this._beaconDetails) {
            const skipped = [
                [
                    leftOut.partial,
                    'not watched from the first room to the way down (failed, abandoned or joined there)',
                ],
                [leftOut.noGain, 'recorded without loot'],
                [leftOut.otherTier, 'with another beacon tier'],
            ].filter(([count]) => count > 0);
            if (skipped.length) {
                line(`Floors left out: ${skipped.map(([count, why]) => `${count} ${why}`).join('; ')}.`);
            }
            line(
                `Each floor is compared with the same floor of a run within ${PAIR_DAYS} days that had as many treasure ` +
                    'rooms, by the beacons placed before the first room was cleared. Beacons added later count as part ' +
                    'of how the floor went, and what they cost is counted. Loot is room and chest loot: the floor ' +
                    'exit pays the same either way. Experience and time are not counted.'
            );
        }
        return block;
    }

    /**
     * The figures behind one band's sentence.
     * @param {Object} band - From `beaconPayoff`
     * @param {function(number): string} gold - Coin formatter
     * @returns {string[]}
     */
    _beaconBandDetails(band, gold) {
        const lines = [
            `Runs by starting beacons: ${band.used.map((row) => `${row.beacons} (${row.runs} run${row.runs === 1 ? '' : 's'})`).join(', ')}`,
        ];
        if (band.gains) {
            const side = (beacons, spread) =>
                `${beacons}: ${gold(spread.average)} a floor (${gold(spread.min)} to ${gold(spread.max)})`;
            lines.push(`Loot with ${side(band.lo, band.gains.lo)}; with ${side(band.hi, band.gains.hi)}`);
            lines.push(
                `After supplies: ${band.net < 0 ? '-' : '+'}${gold(Math.abs(band.net))} a floor, ±${gold(band.margin)}`
            );
        }
        if (band.loot) {
            const named = {
                beacon: 'Beacons',
                shroud: 'Shrouds',
                torch: 'Torches',
            };
            const name = (key) => named[key] || dataManager.getItemDetails?.(key)?.name || key.split('/').pop();
            const parts = [...Object.entries(band.loot), ...Object.entries(band.supplies)].map(
                ([key, n]) => `${name(key)} ${n < 0 ? '-' : '+'}${Math.abs(n).toFixed(1)}`
            );
            lines.push(`Difference a floor: ${parts.join(', ') || 'none'}`);
        }
        return lines;
    }

    /**
     * Rooms shrouded and beacons placed per floor, averaged over the floors the ledger watched from the first
     * room to the descent. A floor seen only in part is left out of every figure, so the count in brackets is the
     * number of whole floors behind the average, and a floor with none says nothing rather than 0.
     * @param {Array<Object>} runs - Ledger records
     * @param {function(HTMLElement): HTMLElement} dim - The panel's dim-line styling
     * @returns {HTMLElement}
     */
    _floorShroudLine(runs, dim) {
        const line = dim(document.createElement('div'));
        const label = document.createElement('span');
        label.textContent = 'Shrouded rooms per floor:';
        line.appendChild(label);
        const floors = recordedFloorNumbers(runs);
        if (!floors.length) {
            const none = document.createElement('span');
            none.textContent = 'no data yet (a floor counts once you watch it from its first room to the way down)';
            line.appendChild(none);
            return line;
        }
        const parts = [];
        for (const floor of floors) {
            const sum = floorSummary(runs, floor);
            if (!sum) continue;
            const chip = document.createElement('span');
            const shown = (n) => n.toFixed(1);
            chip.textContent = `F${floor} ${shown(sum.shroudAverage)} shrouded, ${shown(sum.beaconAverage)} beacons (${sum.floors})`;
            const lit = sum.lit
                ? ` ${sum.lit} of them had beacons placed, which can hide shrouds the floor needed.`
                : '';
            chip.title =
                `Floor ${floor}: on average ${sum.shroudAverage.toFixed(2)} rooms shrouded and ` +
                `${sum.beaconAverage.toFixed(2)} beacons placed, over ${sum.floors} whole floor` +
                `${sum.floors === 1 ? '' : 's'} (watched from the first room to the way down; floors you joined ` +
                `part-way are not counted).${lit}`;
            parts.push(chip);
        }
        parts.forEach((chip) => line.appendChild(chip));
        line.title =
            'Per floor number: rooms cleared by a shroud and beacons placed, averaged over whole floors only. ' +
            'The figure in brackets is how many floors are behind it.';
        return line;
    }

    /**
     * One labyrinth item: held, per-run, the buy decision for X runs, and how
     * many whole runs the held pile already covers.
     *
     * @param {string} itemHrid - The item
     * @param {number} perRun - Full consumption per run
     * @param {number} runs - The run target
     * @param {Array<Object>} inventory - dataManager.getInventory() shape
     * @returns {HTMLElement}
     */
    _labRow(itemHrid, perRun, runs, inventory, need = null) {
        const row = this._grid();
        row.style.padding = '2px 0';

        // Bought-but-unclaimed units are in hand; the unfilled remainder of open buy orders is on its way
        const orders = ownBuyOrders(dataManager.getMarketListings?.(), itemHrid);
        const held = heldInInventory(inventory, itemHrid);
        const needCount = Math.max(0, Math.ceil(perRun * runs) - held - orders.unclaimed - orders.open);
        const prices = getItemPrices(itemHrid);
        const ask = Number(prices?.ask) > 0 ? Number(prices.ask) : null;
        const bid = Number(prices?.bid) > 0 ? Number(prices.bid) : null;

        const heldCell = this._cell(formatLargeNumber(held));

        const icon = itemIcon(itemHrid, 18);
        linkToMarketplace(icon, itemHrid, navigateToMarketplace);
        const name = document.createElement('span');
        name.textContent = dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop();
        Object.assign(name.style, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
        linkToMarketplace(name, itemHrid, navigateToMarketplace);

        const perRunCell = this._cell(`${formatLargeNumber(perRun)}/run`);
        perRunCell.style.color = COLORS.textDim;
        if (need?.basis === 'capacity' && need?.capacity) {
            perRunCell.title = 'Full capacity every run, as the basis pill asks.';
        } else if (need?.observedRuns > 0) {
            perRunCell.title =
                `Average actually spent over your last ${need.observedRuns} recorded run${need.observedRuns === 1 ? '' : 's'} ` +
                `(capacity ${formatLargeNumber(need.capacity)}). Only runs watched from the door count.`;
            perRunCell.style.textDecoration = 'underline dotted';
        } else if (need?.capacity) {
            perRunCell.title =
                'Full capacity — what a run can spend; once a run has been watched from the door this becomes ' +
                'what runs actually spend.';
        }

        const cost = this._cell(ask === null ? '—' : formatLargeNumber(Math.round(ask * perRun)));
        cost.style.color = COLORS.textDim;
        cost.title =
            ask === null ? 'No price known.' : `~${Math.round(ask * perRun).toLocaleString()} coins per run at ask.`;

        const buy = this._cell(needCount ? formatLargeNumber(needCount) : '✓');
        buy.style.color = needCount ? ROW_COLORS.gold : ROW_COLORS.good;
        if (needCount) {
            const strategy = buyStrategy({
                count: needCount,
                ask,
                bid,
                // A lab restock has no running-out clock — the run starts when
                // you start it — so urgency never forces an instant buy here
                secondsLeft: Infinity,
                fillSeconds: this._fillSeconds(itemHrid, needCount),
                maxSpreadPct: this._buyNumber('market_consumableBuyMaxSpreadPct', 2),
                minSavingCoins: this._buyNumber('market_consumableBuyMinSaving', 0),
                minOrderValue: this._buyNumber('market_consumableBuyMinOrderValue', 0),
                instantWithinHours: this._buyNumber('market_consumableBuyInstantWithinHours', 24),
            });
            buy.textContent = `${formatLargeNumber(needCount)} ${strategy.mode === 'order' ? '⏳' : '⚡'}`;
            buy.style.cursor = 'pointer';
            buy.style.textDecoration = 'underline dotted';
            buy.title =
                `Buy ${needCount.toLocaleString()} for ${runs} run${runs === 1 ? '' : 's'}` +
                (ask === null ? '' : ` — about ${Math.round(ask * needCount).toLocaleString()} coins`) +
                `.\n${strategy.mode === 'order' ? 'Place an order' : 'Buy now'}: ${strategy.reason}` +
                (orders.open || orders.unclaimed
                    ? `\n${orders.open.toLocaleString()} already on order, ${orders.unclaimed.toLocaleString()} to collect — netted off.`
                    : '');
            buy.addEventListener('click', (event) => {
                event.stopPropagation();
                this._buy({ itemHrid }, needCount, strategy);
            });
        }

        // Fully covered by orders: still say what has to be collected before it can be used
        if (!needCount && (orders.unclaimed > 0 || orders.open > 0)) {
            buy.textContent = `✓${orders.unclaimed > 0 ? ` (${formatLargeNumber(orders.unclaimed)} to collect)` : ''}`;
            buy.title =
                `${orders.open.toLocaleString()} already on order, ` +
                `${orders.unclaimed.toLocaleString()} to collect before they can be used.`;
        }

        // A supply recent runs never spent has no run-out to state: "0 runs" would read as a shortfall
        const runsHeld = perRun > 0 ? Math.floor(held / perRun) : Infinity;
        const lasts = this._cell(perRun > 0 ? `${formatLargeNumber(runsHeld)} run${runsHeld === 1 ? '' : 's'}` : '—');
        lasts.style.color = runsHeld >= runs ? ROW_COLORS.good : ROW_COLORS.bad;
        if (!(perRun > 0)) lasts.title = 'Your recorded runs spent none of these.';

        // The same two-line form as an item row, so the name and Lasts stay on a narrow panel
        if (this._narrow) return this._stackedRow({ held: heldCell, icon, name, perDay: perRunCell, cost, buy, lasts });

        row.append(heldCell, icon, name, perRunCell, cost, buy, lasts);
        return row;
    }

    /**
     * One player's consumables, with their own summary.
     * @param {Object} player - From `_players`
     * @returns {HTMLElement}
     */
    _playerSection(player) {
        const section = document.createElement('div');
        section.style.marginBottom = '12px';

        // Only your own shortfall is buyable - a party member's supplies are
        // theirs to buy. Their sections still say what they are short of and
        // what it costs, as plain text with nothing to click.
        const readOnly = !player.isCurrent;

        // On the craft route the key is not bought: its shortfall is crafted from
        // materials, so it leaves the buy list, the Buy all walk and the footer's
        // count, and is carried to the footer as a craft instead
        const keyRow = player.forecasts.find((entry) => entry.isKey) || null;
        const crafted = [keyRow, player.chestKey && this._craftChestKeys ? player.chestKey : null].filter(
            (entry) => entry && entry.route === 'craft' && !readOnly
        );
        // On a market route the chest key is restocked like any other row: it
        // belongs in Buy all and the footer's count and cost, while staying out
        // of `forecasts` so it never decides "stops in". On the craft route it is
        // either in the materials bill (the chip on) or left out (the chip off).
        const buyChestKey = player.chestKey && player.chestKey.route !== 'craft' && !readOnly;
        const buyable = [
            ...player.forecasts.filter((entry) => !(crafted.includes(entry) && entry.isKey)),
            ...(buyChestKey ? [player.chestKey] : []),
        ];

        const soonest = firstToRunOut(player.forecasts);
        if (soonest) this._noteRunOut(soonest);
        // The chest key is costed (it is a run cost, as in the combat stats) but is
        // not in `forecasts`, so it cannot be what stops the run
        const sides = costPerDaySides(player.chestKey ? [...player.forecasts, player.chestKey] : player.forecasts);
        const need = refillAll(buyable, this.target.seconds);
        const craftCount = crafted.reduce((sum, row) => sum + (refillFor(row, this.target.seconds).count || 0), 0);

        // What each row is short of — the list the marketplace tabs, the Buy
        // all walk and the footer are all built from, worked out once so none
        // of them can differ from the rows
        const shortfall = buyable
            .map((entry) => ({
                ...refillFor(entry, this.target.seconds),
                onOrder: entry.onOrder || 0,
                itemHrid: entry.itemHrid,
                name: entry.name,
                secondsLeft: entry.secondsLeft,
                held: entry.held,
            }))
            .filter((item) => item.count > 0);

        const heading = document.createElement('div');
        Object.assign(heading.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            borderBottom: `1px solid ${COLORS.border}`,
            paddingBottom: '3px',
            marginBottom: '5px',
        });

        const name = document.createElement('span');
        name.textContent = player.isCurrent ? `${player.name} (you)` : player.name;
        name.style.fontWeight = 'bold';
        name.style.color = player.isCurrent ? COLORS.dataAccent : COLORS.text;

        const stops = document.createElement('span');
        stops.style.marginLeft = 'auto';
        const unknownRates = player.forecasts.filter((entry) => !entry.rateKnown).length;
        if (soonest) {
            stops.textContent = unknownRates
                ? `known: stops in ${shortDuration(soonest.secondsLeft)} · ${soonest.name} · ${unknownRates} rate unknown`
                : `stops in ${shortDuration(soonest.secondsLeft)} · ${soonest.name}`;
            stops.style.color = unknownRates
                ? COLORS.textDim
                : soonest.secondsLeft < this.target.seconds
                  ? ROW_COLORS.bad
                  : ROW_COLORS.good;
        } else if (unknownRates) {
            stops.textContent = `rate unknown for ${unknownRates} item${unknownRates === 1 ? '' : 's'}`;
            stops.style.color = COLORS.textDim;
        } else {
            // Nothing being consumed at all, which is not the same as lasting
            // forever — it usually means an empty slot
            stops.textContent = 'nothing being consumed';
            stops.style.color = COLORS.textDim;
        }

        if (!readOnly) {
            this._registerBuyQueue(player.name || 'You', shortfall);
            // Food and drinks only: a dungeon key is neither
            const supplies = buyable.filter((entry) => !entry.isKey && !entry.isChestKey);
            const hrids = new Set(supplies.map((entry) => entry.itemHrid));
            this._noteShort(
                shortfall.filter((item) => hrids.has(item.itemHrid)),
                supplies.filter((entry) => !entry.rateKnown).length
            );
        }
        heading.append(name, stops);
        section.appendChild(heading);

        section.appendChild(this._columnHeadings());
        for (const entry of player.forecasts) {
            section.appendChild(this._entryRow(entry, entry === soonest, { readOnly }));
        }
        // Drawn dim and last: it is costed but it never stops anything
        if (player.chestKey) section.appendChild(this._entryRow(player.chestKey, false, { readOnly }));

        section.appendChild(this._footer(sides, need, shortfall, { readOnly, crafted, craftCount }));
        return section;
    }

    /** @returns {HTMLElement} */
    _columnHeadings() {
        // The stacked rows label their own figures
        if (this._narrow) return document.createDocumentFragment();
        const row = this._grid();
        row.style.color = COLORS.textDim;
        row.style.marginBottom = '3px';

        for (const [text, align] of [
            ['Held', 'right'],
            ['', 'left'],
            ['Item', 'left'],
            ['Per day', 'right'],
            ['Cost/day', 'right'],
            [`Buy for ${this.target.label}`, 'right'],
            ['Lasts', 'right'],
        ]) {
            const cell = document.createElement('span');
            cell.textContent = text;
            cell.style.textAlign = align;
            row.appendChild(cell);
        }
        return row;
    }

    /**
     * One consumable, laid out the way MCS's CRack lays it out: the count you
     * hold, the icon, the name, then the rates and the countdown.
     *
     * The one that runs out first is colored throughout rather than only in its
     * time column — it is the row the whole panel exists to point at, and a
     * single red figure at the far right is easy to miss.
     *
     * @param {Object} entry - A forecast
     * @param {boolean} isLimiting - Whether this is the one that stops the run
     * @returns {HTMLElement}
     */
    _entryRow(entry, isLimiting, { readOnly = false } = {}) {
        const row = this._grid();
        row.style.padding = '2px 0';

        // A chest key is costed but never stops a run: drawn dim throughout
        const dim = Boolean(entry.isChestKey);
        const textColor = dim ? COLORS.textDim : COLORS.text;

        const held = this._cell(formatLargeNumber(entry.held));
        held.style.color = isLimiting ? ROW_COLORS.bad : textColor;
        if (entry.statedCount) {
            held.title =
                'The count the last party key-count message stated, as of the start of this run - not read from their inventory.';
        }

        const icon = itemIcon(entry.itemHrid, 18);
        linkToMarketplace(icon, entry.itemHrid, navigateToMarketplace);

        const name = document.createElement('span');
        name.textContent = entry.name;
        Object.assign(name.style, {
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: isLimiting ? ROW_COLORS.bad : textColor,
        });
        linkToMarketplace(name, entry.itemHrid, navigateToMarketplace);

        const perDay = this._cell(!entry.rateKnown ? '?' : entry.perDay >= 1 ? `${entry.perDay.toFixed(1)}/day` : '—');
        perDay.style.color = COLORS.textDim;

        // Both sides stacked, because buying costs ask and what you hold is worth
        // bid — averaging them hides a gap that is real money at this scale
        const cost = document.createElement('span');
        Object.assign(cost.style, { textAlign: 'right', lineHeight: '1.15', fontSize: '90%' });
        const sides = entry.costPerDaySides;
        if (!entry.rateKnown) {
            cost.textContent = '—';
            cost.title = 'Cost unavailable because the consumption rate is unknown.';
            cost.style.color = COLORS.textDim;
        } else if (sides.ask === null && sides.bid === null) {
            cost.textContent = '—';
            cost.style.color = COLORS.textDim;
        } else {
            cost.appendChild(this._side('Ask', sides.ask, entry.askEstimated));
            cost.appendChild(this._side('Bid', sides.bid, entry.bidEstimated));
            if (entry.route === 'craft') {
                cost.title = "Priced at the key's craft cost, because the key pricing setting is craft cost.";
            }
        }

        const need = refillFor(entry, this.target.seconds);
        const buy = this._cell(need.rateUnknown ? '?' : need.count ? formatLargeNumber(need.count) : '✓');
        buy.style.color = need.rateUnknown ? COLORS.textDim : need.count ? ROW_COLORS.gold : ROW_COLORS.good;

        if (need.rateUnknown) {
            buy.title = 'Rate unknown. A food sim or dungeon chest measurement is needed to calculate a refill.';
        }

        if (need.count && readOnly) {
            // Their shortfall, for reading: nobody can buy for them from here
            buy.textContent = formatLargeNumber(need.count);
            buy.style.color = COLORS.textDim;
            buy.title = 'What they are short of for this duration. Only they can buy it.';
        } else if (need.count && entry.isKey && entry.route === 'craft') {
            if (entry.isChestKey && !this._craftChestKeys) {
                buy.textContent = formatLargeNumber(need.count);
                buy.style.color = COLORS.textDim;
                buy.title =
                    'Your key pricing is craft cost, and chest keys are left out of the materials list. ' +
                    'Switch "chest keys" on beside the key pricing chip in the readiness card to include them.';
            } else {
                buy.textContent = `${formatLargeNumber(need.count)} ⚒`;
                buy.style.cursor = 'pointer';
                buy.style.textDecoration = 'underline dotted';
                buy.title =
                    `Craft ${need.count.toLocaleString()} ${entry.name}.\nOpens the marketplace with the materials ` +
                    'still missing for them, net of what you hold, with Artisan applied. ' +
                    'The readiness card has the craft-versus-buy verdict.';
                buy.addEventListener('click', (event) => {
                    event.stopPropagation();
                    this._openKeyMaterials([entry]);
                });
            }
        } else if (need.count) {
            // No sell listing at all (empty, or only the game's market value standing in for one) is told
            // apart from a priced one, so a bid-only book is bought by order
            const realBid = entry.costPerDaySides.bid && !entry.bidEstimated ? entry.costPerDaySides.bid : null;
            const noAsk = !entry.costPerDaySides.ask || entry.askEstimated;
            const strategy = buyStrategy({
                count: need.count,
                // What an instant buy pays: the raw top ask, not the player's Buy side (a bid under a patient mode)
                ask: noAsk && realBid ? null : (entry.askPrice ?? entry.price),
                bid: realBid && entry.perDay ? realBid / entry.perDay : null,
                secondsLeft: entry.secondsLeft,
                fillSeconds: this._fillSeconds(entry.itemHrid, need.count),
                // The bulk sell assistant's rules, mirrored for buying and read
                // from their own settings so this panel and the settings page
                // can never disagree
                maxSpreadPct: this._buyNumber('market_consumableBuyMaxSpreadPct', 2),
                minSavingCoins: this._buyNumber('market_consumableBuyMinSaving', 0),
                minOrderValue: this._buyNumber('market_consumableBuyMinOrderValue', 0),
                instantWithinHours: this._buyNumber('market_consumableBuyInstantWithinHours', 24),
            });

            // The recommendation is on the face of it, because it is the whole
            // reason to press one of these rather than open the marketplace
            buy.textContent = `${formatLargeNumber(need.count)} ${strategy.mode === 'order' ? '⏳' : '⚡'}`;
            buy.style.cursor = 'pointer';
            buy.style.textDecoration = 'underline dotted';
            const opens = config.getSetting('market_consumableBuyOpenRecommended')
                ? `\nOpens the ${strategy.mode === 'order' ? 'buy-listing' : 'Buy Now'} form with the quantity filled in.`
                : '';
            buy.title =
                `Buy ${need.count.toLocaleString()}` +
                (need.cost === null ? '' : ` for about ${Math.round(need.cost).toLocaleString()} coins`) +
                `.\n${strategy.mode === 'order' ? 'Place an order' : 'Buy now'}: ${strategy.reason}` +
                opens +
                (strategy.measured ? '' : '\nOpen it in the marketplace once to measure its queue.') +
                (entry.onOrder || entry.unclaimedBought
                    ? `\n${(entry.onOrder || 0).toLocaleString()} already on order (not counted again), ` +
                      `${(entry.unclaimedBought || 0).toLocaleString()} to collect (counted as in hand for the runout).`
                    : '') +
                (entry.routeNote ? `\n${entry.routeNote}` : '');
            if (entry.onOrder > 0) buy.textContent += ` (${formatLargeNumber(entry.onOrder)} on order)`;
            if (entry.unclaimedBought > 0)
                buy.textContent += ` (${formatLargeNumber(entry.unclaimedBought)} to collect)`;
            buy.addEventListener('click', (event) => {
                event.stopPropagation();
                this._buy(entry, need.count, strategy);
            });
        }

        // Fully covered by orders: the row is a tick, but the units still have to be collected to be used
        if (!need.count && !need.rateUnknown && (entry.unclaimedBought > 0 || entry.onOrder > 0)) {
            buy.textContent = `✓${entry.unclaimedBought > 0 ? ` (${formatLargeNumber(entry.unclaimedBought)} to collect)` : ''}`;
            buy.title =
                `${(entry.onOrder || 0).toLocaleString()} already on order, ` +
                `${(entry.unclaimedBought || 0).toLocaleString()} to collect before they can be used.`;
        }

        const lasts = this._cell(
            !entry.rateKnown ? '?' : Number.isFinite(entry.secondsLeft) ? shortDuration(entry.secondsLeft) : '∞'
        );
        if (entry.isChestKey && Number.isFinite(entry.held)) {
            lasts.title = `Opens up to ${formatLargeNumber(entry.held)} chest${entry.held === 1 ? '' : 's'} (one key each).`;
        }
        if (dim || !Number.isFinite(entry.secondsLeft)) lasts.style.color = COLORS.textDim;
        // Measured against the target rather than a fixed hour: with "3 days"
        // chosen, something lasting two of them is exactly what you opened this
        // to find, and green was the panel disagreeing with its own Buy column
        else
            lasts.style.color =
                isLimiting || entry.secondsLeft < this.target.seconds ? ROW_COLORS.bad : ROW_COLORS.good;

        if (this._narrow) return this._stackedRow({ held, icon, name, perDay, cost, buy, lasts });

        row.append(held, icon, name, perDay, cost, buy, lasts);
        return row;
    }

    /**
     * The narrow-panel form of an item row: the icon, name and Lasts on one
     * line, and what is held, the rate, the cost and the Buy button under it.
     * The same cells as the wide row, so nothing is computed twice.
     *
     * @param {Object} cells - The wide row's cells
     * @returns {HTMLElement}
     */
    _stackedRow({ held, icon, name, perDay, cost, buy, lasts }) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'flex',
            flexDirection: 'column',
            gap: '3px',
            padding: '4px 0',
            minWidth: '0',
        });

        const top = document.createElement('div');
        Object.assign(top.style, { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' });
        Object.assign(name.style, { flex: '1 1 0', minWidth: '0' });
        lasts.style.flex = '0 0 auto';
        lasts.style.fontWeight = 'bold';
        top.append(icon, name, lasts);

        const bottom = document.createElement('div');
        Object.assign(bottom.style, {
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '4px 12px',
            paddingLeft: '24px',
            minWidth: '0',
        });
        held.textContent = `${held.textContent} held`;
        held.style.textAlign = 'left';
        perDay.style.textAlign = 'left';
        cost.style.textAlign = 'left';
        // A finger-sized target for the one control on the line
        Object.assign(buy.style, { marginLeft: 'auto', padding: '4px 8px', minHeight: '20px', textAlign: 'center' });
        bottom.append(held, perDay, cost, buy);

        row.append(top, bottom);
        return row;
    }

    /**
     * One side of the book, on its own line.
     * @param {string} label - `Ask` or `Bid`
     * @param {number|null} value - Coins per day
     * @param {boolean} [estimated] - The figure comes from the game's value map, not a listing
     * @returns {HTMLElement}
     */
    _side(label, value, estimated = false) {
        const line = document.createElement('div');
        // "~" is the estimate mark the market tooltips use: a price from the game's value map, not a listing
        const mark = estimated && value !== null ? '~' : '';
        line.textContent = `${label}: ${mark}${value === null ? '—' : formatLargeNumber(Math.round(value))}`;
        if (mark) line.title = `${label} is estimated from the game's market value; nobody has listed it on this side.`;
        line.style.color = COLORS.textDim;
        line.style.whiteSpace = 'nowrap';
        return line;
    }

    /**
     * @param {{ask: number, bid: number}} sides - Cost per day
     * @param {{items: number, cost: number, unpriced: number, unrated: number}} need - Total shortfall
     * @param {Array<Object>} shortfall - What to buy, per item
     * @returns {HTMLElement}
     */
    _footer(sides, need, shortfall, { readOnly = false, crafted = [], craftCount = 0 } = {}) {
        const footer = document.createElement('div');
        Object.assign(footer.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '2px 8px',
            flexWrap: 'wrap',
            borderTop: `1px solid ${COLORS.border}`,
            marginTop: '5px',
            paddingTop: '4px',
            fontWeight: 'bold',
        });

        const label = document.createElement('span');
        label.textContent = 'Total Cost/Day:';
        label.style.color = COLORS.accent;

        const value = document.createElement('span');
        value.textContent =
            `Ask: ${formatConsumableCostSide(sides.ask, sides.askUnpriced, sides.askUnknown, sides.askEstimated)} / ` +
            `Bid: ${formatConsumableCostSide(sides.bid, sides.bidUnpriced, sides.bidUnknown, sides.bidEstimated)}`;
        value.style.whiteSpace = 'nowrap';

        // The restock text can be a whole clause; it wraps inside the panel
        const buy = document.createElement('span');
        Object.assign(buy.style, { marginLeft: 'auto', minWidth: '0', overflowWrap: 'anywhere', textAlign: 'right' });

        if (readOnly) {
            // What it would cost them to restock, for reading: not a control
            if (need.items) {
                buy.textContent =
                    `Short ${formatLargeNumber(need.items)}` +
                    (need.unrated ? ` known · ${need.unrated} rate unknown` : '') +
                    ` · ${formatRestockCost(need.cost, need.unpriced, need.estimated)}`;
                buy.style.color = COLORS.textDim;
                buy.title =
                    'What they are short of for this duration and what it would cost. Only they can buy it.' +
                    (need.unpriced ? `\n${need.unpriced} item(s) could not be priced and are not in this total.` : '') +
                    (need.estimated
                        ? `\n~ ${need.estimated} item(s) are priced from the game's market value, not a listing.`
                        : '');
            } else if (need.unrated) {
                buy.textContent = `Rate unknown for ${need.unrated} item${need.unrated === 1 ? '' : 's'}`;
                buy.style.color = COLORS.textDim;
            } else {
                buy.textContent = 'Stocked ✓';
                buy.style.color = ROW_COLORS.good;
            }
        } else if (need.items || craftCount) {
            // The whole restock in one gesture. Buying it a row at a time means
            // a trip back to this panel between each one, and this panel is
            // behind the marketplace you would be standing in.
            const buyText = need.items
                ? `Buy all ${formatLargeNumber(need.items)}` +
                  (need.unrated ? ` known · ${need.unrated} rate unknown` : '') +
                  ` · ${formatRestockCost(need.cost, need.unpriced, need.estimated)}`
                : '';
            // Keys on the craft route are not part of the count above: they are shopped as materials
            const craftText = craftCount ? `${buyText ? ' + ' : 'Craft '}${formatLargeNumber(craftCount)} keys ⚒` : '';
            buy.textContent = buyText + craftText;
            buy.style.color = ROW_COLORS.gold;
            buy.style.cursor = 'pointer';
            buy.style.textDecoration = 'underline dotted';
            buy.title =
                'Open the marketplace with a tab per item, each showing what is missing.' +
                (need.unpriced ? `\n${need.unpriced} item(s) could not be priced and are not in this total.` : '') +
                (need.estimated
                    ? `\n~ ${need.estimated} item(s) are priced from the game's market value, not a listing.`
                    : '') +
                (need.unrated ? `\n${need.unrated} item(s) have unknown consumption rates.` : '');
            buy.addEventListener('click', (event) => {
                event.stopPropagation();
                // One trip: the key materials and the rest go in a single list, because opening a second
                // bill replaces the first
                if (craftCount) this._openKeyMaterials(crafted, shortfall);
                else if (shortfall.length) this._openShoppingList(shortfall);
            });
        } else if (need.unrated) {
            buy.textContent = `Rate unknown for ${need.unrated} item${need.unrated === 1 ? '' : 's'}`;
            buy.style.color = COLORS.textDim;
            buy.title = 'No restock total is available until these consumption rates are known.';
        } else {
            buy.textContent = 'Stocked ✓';
            buy.style.color = ROW_COLORS.good;
        }

        footer.append(label, value, buy);
        return footer;
    }

    /** The one grid every line shares, so the columns line up */
    _grid() {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: '64px 20px minmax(0, 1fr) 76px 84px 74px 64px',
            gap: '6px',
            alignItems: 'baseline',
        });
        return row;
    }

    /**
     * @param {string} text - Cell contents
     * @returns {HTMLElement}
     */
    _cell(text) {
        const cell = document.createElement('span');
        cell.textContent = text;
        cell.style.textAlign = 'right';
        cell.style.whiteSpace = 'nowrap';
        return cell;
    }

    /**
     * Repaint because a setting the body reads was changed somewhere else.
     *
     * Through the tick rather than straight into `_render`, so it keeps the
     * tick's manners: a folded panel and a control somebody is in the middle of
     * are left alone.
     * @returns {void}
     */
    refreshFromSettings() {
        if (!this.panel) return;
        this._tick();
    }

    _remove() {
        this._unsubscribePulls?.();
        this._unsubscribePulls = null;
        clearInterval(this.refreshId);
        this.refreshId = null;
        this.detachDrag?.();
        this.detachDrag = null;
        this.detachResize?.();
        this.detachResize = null;
        this.minimizeCtl?.destroy();
        this.minimizeCtl = null;
        this._escapeReg?.release();
        this._escapeReg = null;

        if (!this.panel) return;
        unregisterFloatingPanel(this.panel);
        this.panel.remove();
        this.panel = null;
        this.bodyEl = null;
    }
}

export const consumablesPanel = new ConsumablesPanel();

// Both at module scope, and both wait on storage internally: the target has to
// be back before the panel draws a week's shortfall as a day's, and the panel
// has to reopen if the page was left with it up.
consumablesPanel.loadSettings();
consumablesPanel.restore();

// Every setting the body reads while it draws. The body is only ever rebuilt by
// the five-second tick, so a flip made on the settings page used to leave the
// panel quoting the old answer until the tick came round — the comment beside
// the buy thresholds claimed "this panel and the settings page can never
// disagree", which was true only between ticks. Subscribed at module scope with
// the rest of this panel's wiring, since it has no feature-registry lifecycle.
for (const key of [
    // Cost per day and the refill cost are priced on the player's Buy side
    'profitCalc_pricingMode',
    ...PATIENT_TICK_SETTING_KEYS,
    'consumables_idleLoadoutPlan',
    'consumables_labPerRunBasis',
    'labyrinthRunLedger',
    'market_consumableBuyOpenRecommended',
    'market_consumableBuyMaxSpreadPct',
    'market_consumableBuyMinSaving',
    'market_consumableBuyMinOrderValue',
    'market_consumableBuyInstantWithinHours',
]) {
    config.onSettingChange(key, () => consumablesPanel.refreshFromSettings());
}
// "Plan these" follows the Craft Planner: look again once it has had the change (the tick catches a later start)
config.onSettingChange('craftPlanner', () => setTimeout(() => consumablesPanel.refreshFromSettings(), 0));

// At module scope with the rest, because the panel has no feature-registry
// lifecycle to hang it off: it starts itself here and there is no setting
// that switches it off, so "imported" and "available" are the same thing.
registerCommand({
    name: 'Consumables',
    row: 'consumables',
    hint: 'What your teas and food cost, and how long the pile lasts',
    run: () => consumablesPanel.toggle(),
});

// And restored again on every character switch. The open flags are per
// character, so running the pass once at module scope meant only the character
// logged in first ever had its panel come back — while the previous character's
// panel simply carried on, showing their stock against their plan. The teardown
// passes `remember: false` on purpose: a switch is not the user closing the
// panel, and recording it as one would write the departing character's
// arrangement into the arriving character's flags.
dataManager.on('character_switched', () => {
    // A walk is the departed character's shortfall and form: nothing of it may press anything for
    // the arriving one
    consumablesPanel._dropBuyWalk();
    // Nor a quantity a Buy press parked and no buy form took yet: it is the departed character's
    // shortfall, and the arriving one's next buy form for that item would be filled with it
    consumablesPanel.autofill.clearQuantity?.();
    consumablesPanel.hide({ remember: false });
    consumablesPanel._planNote = null;
    consumablesPanel.reloadIdlePins();
    consumablesPanel.restore();
});

// The module-scope `loadSettings()` above runs before anyone is logged in, so
// the pins it read were keyed on 'default' — this is the first read that can
// name a character
dataManager.on('character_initialized', () => consumablesPanel.reloadIdlePins());

// An order filling or being claimed changes what is still to buy; the tick would catch it within
// seconds, this makes it immediate
dataManager.on('market_listings_updated', () => consumablesPanel.refreshFromSettings());

// The run that just ended belongs in the labyrinth figures of a panel left open
dataManager.on('labyrinth_run_recorded', (recorded) => consumablesPanel.onRunRecorded(recorded));
// The beacon lines wait for the calculator that prices the loot
dataManager.on('expected_value_initialized', () => consumablesPanel.refreshFromSettings());

/** Console handle, since a panel that only opens from the overlay is hard to reach */
if (typeof window !== 'undefined') {
    window.Toolasha = window.Toolasha || {};
    window.Toolasha.Debug = window.Toolasha.Debug || {};
    window.Toolasha.Debug.consumables = () => {
        const data = combatStatsDataCollector.getLatestData();
        console.log('[Consumables] players:', data?.players?.length ?? 0);
        for (const player of data?.players || []) {
            const stats = calculatePlayerStats(player, data.durationSeconds || 0);
            console.log(` ${player.name}:`, forecastAll(stats?.consumableBreakdown));
        }
        return dataManager.getCurrentCharacterId?.();
    };
}
