/**
 * Missing Materials Marketplace Button
 * Adds button to production, enhancement and alchemy panels that opens marketplace with tabs for missing materials
 */

import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import {
    findActionInput,
    attachInputListeners,
    performInitialUpdate,
    onActionPanelsRefresh,
    onDetailPanel,
    resolveDetailPanel,
} from '../../utils/action-panel-helper.js';
import {
    calculateMaterialRequirements,
    mergeMaterialsByItem,
    calculateEnhancementWholeAttempts,
    calculateQueuedMaterialsForAction,
    unclaimedBoughtCount,
} from '../../utils/material-calculator.js';
import { pickedLoadoutId, watchPanelLoadout } from './panel-loadout-context.js';
import { upgradeLevelForPanel, watchUpgradeSlot } from '../../utils/upgrade-slot.js';
import { artisanTeaShortfall } from '../../utils/drink-calculator.js';
import { formatWithSeparator, formatKMB } from '../../utils/formatters.js';
import { getItemPriceInfo, getItemPrices } from '../../utils/market-data.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { snapshotOrderCredit, orderCreditState } from '../../utils/order-credit.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { createAutofillManager, findQuantityInput } from '../../utils/marketplace-autofill.js';
import {
    createMaterialTab,
    updateTabBadge,
    createClearAllTabsControl,
    insertTabInOrder,
    removeMaterialTabs,
    setupMarketplaceCleanupObserver,
    navigateToMarketplace,
    navigateToMarketListingsTab,
    visibleTabsContainer,
    attachRegularTabClearListener,
} from '../../utils/marketplace-tabs.js';
import { buyStrategy } from '../../utils/consumable-forecast.js';
import { showToast } from '../../utils/toast.js';
import { addStyles } from '../../utils/dom.js';
import {
    getProtectionItemFromUI,
    getProtectFromLevelFromUI,
    getCurrentEnhancementLevel,
} from './enhancement-display.js';
import {
    isProtectionUnset,
    resolveBestProtectionPlan,
    describeBestProtectionPlan,
    planRequirementLines,
    summarizeBestProtectionPlan,
} from './best-protection-plan.js';
import { publishPlanBill, planBillKey, syncPlanSummaryBox, PLAN_BOX_ID } from './plan-summary-box.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { buildItemHash } from '../../utils/item-hash.js';
import { readAlchemyPanelSelection } from '../alchemy/alchemy-profit.js';
import { openAlchemyOnItem, selectAlchemyTab as selectAlchemyTabAt } from '../../utils/alchemy-navigation.js';
import { getCatalystWhatIfResult, onCatalystWhatIfChange } from '../alchemy/alchemy-catalyst-whatif.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import { findEnhancingInput } from '../../utils/enhancing-inputs.js';
import { testerShopEnabled, testerShopCoinCost } from '../../utils/tester-shop.js';
// The walk to the Tester tab is shared with the Item Dictionary's ability-book
// panel — see utils/tester-shop-nav.js
import { findTesterTab, setShopFilter, openTesterShopPage } from '../../utils/tester-shop-nav.js';
import {
    allReservations,
    effectiveInventory,
    onReservationsChanged,
    INVENTORY_LOCATION,
    release,
    reserve,
    reservedElsewhere,
    shortfallNote,
} from '../../utils/inventory-reservations.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL } from '../../utils/game-maximums.js';
import { goalPlanner } from '../../utils/bundle-bridge.js';
import {
    BILL_LINE_FIELDS,
    describeLineTerms,
    fillBillForm,
    mergeLineTerms,
    noteNothingFilled,
} from './bill-line-price.js';

/**
 * The owner this feature claims stock under, while its tabs are open.
 *
 * One id and not one per action: only one bill of materials is ever open at a
 * time (`storedActionHrid` and its siblings are single-valued), so a second bill
 * replacing the first is exactly right. Transient — the claim goes when the
 * player leaves the marketplace, and the ledger's TTL is only a backstop for
 * tabs that were never left properly.
 */
const RESERVATION_OWNER = 'missingMats';

/**
 * This feature's owner id for the marketplace tabs it pins — distinct from
 * `RESERVATION_OWNER`, which names the inventory-reservation ledger claim
 * rather than a DOM tab. Passed to `createMaterialTab` / `createClearAllTabsControl`
 * and to `removeMaterialTabs({ owner })`, so this feature's own tab-strip
 * rebuilds and teardowns never sweep up another feature's pinned tabs (the
 * shopping list's, in particular) the way the unscoped calls used to.
 */
const TAB_OWNER = 'missing-materials';

/**
 * Module-level state
 */
let cleanupObserver = null;
const currentMaterialsTabs = [];
let domObserverUnregister = null;
let enhancementDomObserverUnregister = null;
let unsubscribeRefresh = null;
/** Unregisters the two setting listeners */
let settingUnsubscribes = [];
let unsubscribePanelReservations = null;
let panelRedrawQueued = false;
let processedPanels = new WeakSet();
let processedEnhancingPanels = new WeakSet();
let enhancingPanelWatchers = [];
let inventoryUpdateHandler = null;
let unsubscribeBaseReservations = null;
let baseQueueHandler = null;
let billListingsHandler = null;
let billOrdersSettingOff = null;
/** The last line a tab armed the buy form for: `{itemHrid, level, quantity}` */
let armedLine = null;
/** Counts tab presses that open a form, so an older one gives way */
let linePress = 0;
let billCharacterHandler = null;
let billGeneration = 0;
let storedActionHrid = null;
let storedNumActions = 0;
let storedEnhancementContext = null;
/**
 * Per-panel Missing Mats adjustments for Enhancing: the attempts to buy for (null = the computed
 * value) and the copies to enhance. In memory only; reset when the item, target, protection or
 * repeat count changes.
 * @type {WeakMap<HTMLElement, {key: string, attempts: number|null, copies: number}>}
 */
const enhancementAdjustments = new WeakMap();
const CONTROLS_ID = 'mwi-missing-mats-controls';
/**
 * Not a limit on what a player may ask for, a guard against a pasted or garbled figure. The bill is
 * cost x attempts x copies, so two figures at the guard can pass 1e18 and far exceed exact integers; the
 * calculator therefore caps each line's total at Number.MAX_SAFE_INTEGER, which keeps it plain digits.
 */
const ADJUST_GUARD = 1e9;
/** A plain bill of materials opened from elsewhere (a house level), kept for live updates */
let storedMaterialList = null;
/** What a line with no order credit reads: nothing delivered by open orders, nothing to add back */
const NO_CREDIT = Object.freeze({ openFilled: 0, addBack: 0 });
/** The level the open bill's upgrade item is wanted at, kept so live updates do not lose it */
let storedUpgradeBaseAcquisition = null;
/**
 * The locked Equipment Watch card the open bill is for, then the cards whose claims it is not counted against: while
 * the first one's claim stands, the tabs make none beside it
 */
let storedClaimedBy = null;

/** Whether the card behind the open bill holds its materials itself */
const cardHoldsBill = () => Boolean(storedClaimedBy && allReservations()[storedClaimedBy[0]]);

/** Who the open craft's bill is counted for: the tabs, and the card behind them */
function billOwners(claimedBy = storedClaimedBy) {
    return claimedBy ? [RESERVATION_OWNER, ...claimedBy] : RESERVATION_OWNER;
}
let storedUpgradeItemLevel = 0; // null: the panel's upgrade slot was empty
let storedLoadoutId = null; // the panel's Loadout pick the open craft bill was counted with
const panelPickWatches = new Map(); // panel -> stops watching its Loadout pick and upgrade slot
/**
 * The Alchemy panel's bill, kept for live updates and the Return tab:
 * `{itemHrid, actionType, numActions}`.
 * @type {{itemHrid: string, actionType: string|null, numActions: number}|null}
 */
let storedAlchemyContext = null;
/** Alchemy panels being watched → their teardown */
const alchemyPanelWatchers = new Map();
let alchemyDomObserverUnregister = null;
let alchemyRefreshTimeout = null;
/** dataManager listeners that redraw the Alchemy button: inventory and queue */
let alchemyDataHandler = null;
/** Unsubscribe from the profit display's catalyst what-if */
let alchemyWhatIfUnsubscribe = null;
const ALCHEMY_PANEL_SELECTOR = '[class*="SkillActionDetail_alchemyComponent"]';
/**
 * Its own id, not the production button's: the Alchemy panel is also a detail
 * panel, and the production path removes `#mwi-missing-mats-button` from every
 * panel it is handed before deciding the panel is not a production one.
 */
const ALCHEMY_BUTTON_ID = 'mwi-alchemy-missing-mats-button';
const timerRegistry = createTimerRegistry();
const autofillManager = createAutofillManager('MissingMats-Actions');

/**
 * Enhancement panel debounce timeout
 */
let enhancementDebounceTimeout = null;

/**
 * Production action types (where button should appear)
 */
const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

/** Label every Missing Mats button carries */
const MIRROR_HRID = '/items/philosophers_mirror';
const ENHANCE_ACTION_HRID = '/actions/enhancing/enhance';
const ENHANCE_INVENTORY_LOCATION = '/item_locations/inventory';
const BUTTON_LABEL = 'Missing Mats Marketplace';

/**
 * What the button will buy: the lines that get a marketplace tab with something
 * still missing. Coins never reach the bill, and a non-tradeable line cannot be
 * bought, so neither is counted.
 *
 * @param {Array<Object>} materials - Lines from the material calculator
 * @returns {Array<Object>} Lines with a quantity to buy
 */
export function buyableMissing(materials) {
    if (!Array.isArray(materials)) return [];
    return materials.filter((m) => m && m.isTradeable !== false && m.missing > 0 && m.itemHrid !== '/items/coin');
}

/**
 * What buying every missing line costs at the buy-side price the pricing mode picks.
 *
 * A line with no price is left out and counted, never valued at 0, so the caller can show the sum as
 * a floor; a line priced off the game's official value rather than a listing is counted too.
 *
 * @param {Array<Object>} materials - Lines from the material calculator
 * @param {(itemHrid: string, enhancementLevel: number) => {price: number|null, estimated?: boolean}} [priceOf] -
 *   Unit price of a line
 * @returns {{total: number, unpriced: string[], estimated: string[]}} Coins, and the names left out or estimated
 */
export function missingBuyTotal(materials, priceOf = defaultBuyPrice) {
    let total = 0;
    const unpriced = [];
    const estimated = [];
    for (const line of buyableMissing(materials)) {
        const info = priceOf(line.itemHrid, line.enhancementLevel || 0) || {};
        if (!(info.price > 0)) {
            unpriced.push(line.itemName);
            continue;
        }
        total += info.price * line.missing;
        if (info.estimated) estimated.push(line.itemName);
    }
    return { total, unpriced, estimated };
}

/**
 * Unit price of a material to buy: the buy side of the pricing mode, quoted off the order book.
 * @param {string} itemHrid - Material
 * @param {number} [enhancementLevel] - Level of the line; a +9 copy is its own listing
 * @returns {{price: number|null, estimated: boolean}} Price and whether it is an estimate
 */
function defaultBuyPrice(itemHrid, enhancementLevel = 0) {
    return getItemPriceInfo(itemHrid, { enhancementLevel, context: 'profit', side: 'buy', marketQuote: true });
}

/**
 * Unit price resolver for a bill's total that follows where the button sends the player: when the
 * Tester shop takes the bill (test server, `pricing_testerShop`, and it sells some line), a line it
 * sells costs the shop's coins and every other line the market's buy side. Anywhere else, undefined
 * so the caller keeps the market resolver. A line the shop does not price stays on the market, and a
 * missing price is still reported as unpriced by {@link missingBuyTotal}, never summed as 0.
 * @param {Array<Object>} materials - Lines from the material calculator
 * @returns {Function|undefined} priceOf for {@link missingBuyTotal}
 */
export function bundleBuyPriceOf(materials) {
    if (!wantsTesterShop(materials)) return undefined;
    return (itemHrid, enhancementLevel = 0) => {
        // The shop's price is for the item as it sells it, never for an enhanced copy
        const coins = enhancementLevel > 0 ? 0 : testerShopCoinCost(itemHrid);
        return coins > 0 ? { price: coins, estimated: false } : defaultBuyPrice(itemHrid, enhancementLevel);
    };
}

/**
 * Label and tooltip for a button, from the same lines it will open.
 *
 * @param {Array<Object>} materials - Lines from the material calculator
 * @param {{note?: string, withTotal?: boolean, priceOf?: Function}} [options] - `note` is appended to the
 *   tooltip; `withTotal` adds the coins it takes to buy every line (see {@link missingBuyTotal})
 * @returns {{label: string, title: string, count: number}} Nothing missing leaves the plain label
 */
export function describeMissingMaterials(materials, { note = '', withTotal = false, priceOf } = {}) {
    const buy = buyableMissing(materials);
    if (buy.length === 0) return { label: BUTTON_LABEL, title: '', count: 0 };
    const list = buy.map((m) => `${m.itemName} ×${formatWithSeparator(m.missing)}`).join(', ');
    const lines = [`Will buy: ${list}`];
    let label = `${BUTTON_LABEL} · ${buy.length} ${buy.length === 1 ? 'item' : 'items'}`;
    if (withTotal) {
        const { total, unpriced, estimated } = missingBuyTotal(materials, priceOf);
        if (unpriced.length === buy.length) {
            label += ' · no price';
            lines.push(`No price for ${unpriced.join(', ')}.`);
        } else {
            // A sum missing some lines is a floor, never the whole cost
            const floor = unpriced.length ? '≥ ' : '';
            const flag = unpriced.length || estimated.length ? ' ⚠' : '';
            label += ` · ${floor}${formatKMB(total)}${flag}`;
            lines.push(`Costs about ${formatWithSeparator(Math.round(total))} coins at your buy-side prices.`);
            if (unpriced.length) lines.push(`Left out, no price: ${unpriced.join(', ')}.`);
            if (estimated.length) {
                lines.push(`Estimated from the game's item value, no listing: ${estimated.join(', ')}.`);
            }
        }
    }
    if (note) lines.push(note);
    return { label, title: lines.join('\n'), count: buy.length };
}

/** Let go a shopping bill's claim no tab stands for */
async function releaseStaleBill() {
    try {
        await release(RESERVATION_OWNER);
    } catch (error) {
        console.error('[MissingMats] Releasing a stale claim failed:', error);
    }
}

/**
 * Initialize missing materials button feature
 */
export function initialize() {
    // No tabs are up yet: a bill's claim still standing was left by a page that closed on it
    releaseStaleBill();
    ensureCleanupObserver();
    autofillManager.initialize();

    // Watch for production action panels appearing
    domObserverUnregister = onDetailPanel((context) => processActionPanel(context.panel));

    // Watch for enhancement panels appearing
    enhancementDomObserverUnregister = domObserver.onClass(
        'MissingMaterialsButton-EnhancingPanel',
        'SkillActionDetail_enhancingComponent__17bOx',
        (panel) => processEnhancingPanel(panel)
    );

    // The button's missing list reads the action queue; a finite queue change
    // must redraw a panel already on screen
    unsubscribeRefresh = onActionPanelsRefresh((panel, value) => updateButtonForPanel(panel, value));
    // It reads the reservation ledger too. A closed plan's claim is let go just after the next panel has drawn
    unsubscribePanelReservations = onReservationsChanged(redrawPanelsForClaims);

    // Watch for Alchemy panels appearing
    alchemyDomObserverUnregister = domObserver.onClass(
        'MissingMaterialsButton-AlchemyPanel',
        'SkillActionDetail_alchemyComponent',
        (panel) => processAlchemyPanel(panel)
    );
    // The Alchemy bill reads the bag and the queue; either moving redraws it
    alchemyDataHandler = () => scheduleAlchemyUpdate();
    dataManager.on('items_updated', alchemyDataHandler);
    dataManager.on('actions_updated', alchemyDataHandler);
    // A catalyst picked in the profit display's what-if joins the bill
    alchemyWhatIfUnsubscribe = onCatalystWhatIfChange(() => scheduleAlchemyUpdate());

    // Either setting changes what an open panel should show, and nothing else would redraw it
    settingUnsubscribes = ['actions_missingMaterialsButton', 'actions_missingMaterialsButton_ignoreQueue'].map((key) =>
        config.onSettingChange?.(key, redrawOpenPanels)
    );

    // Process existing panels
    processActionPanels();
    processExistingEnhancingPanels();
    document.querySelectorAll(ALCHEMY_PANEL_SELECTOR).forEach((panel) => processAlchemyPanel(panel));
}

/**
 * Watch for the marketplace being left, once. Every bill needs it, and a bill can be opened with the button's own
 * setting off, which skips `initialize()`.
 */
function ensureCleanupObserver() {
    cleanupObserver ||= setupMarketplaceCleanupObserver(handleMarketplaceCleanup, currentMaterialsTabs);
}

/** Redraw the button on every panel now open, after one of its settings changed */
function redrawOpenPanels() {
    document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]').forEach((panel) => {
        const input = findActionInput(panel);
        if (input) updateButtonForPanel(panel, input.value);
    });
    document
        .querySelectorAll('[class*="SkillActionDetail_enhancingComponent"]')
        .forEach((panel) => updateEnhancementButton(panel));
    scheduleAlchemyUpdate();
}

/**
 * Cleanup function
 */
export function cleanup() {
    for (const unsubscribe of settingUnsubscribes) unsubscribe?.();
    settingUnsubscribes = [];

    if (domObserverUnregister) {
        domObserverUnregister();
        domObserverUnregister = null;
    }
    if (unsubscribeRefresh) {
        unsubscribeRefresh();
        unsubscribeRefresh = null;
    }
    unsubscribePanelReservations?.();
    unsubscribePanelReservations = null;

    if (enhancementDomObserverUnregister) {
        enhancementDomObserverUnregister();
        enhancementDomObserverUnregister = null;
    }

    // Disconnect marketplace cleanup observer
    if (cleanupObserver) {
        cleanupObserver();
        cleanupObserver = null;
    }

    autofillManager.cleanup();

    // Remove any existing custom tabs
    handleMarketplaceCleanup();

    // Disconnect enhancing panel mutation watchers
    enhancingPanelWatchers.forEach((unwatch) => unwatch());
    enhancingPanelWatchers = [];

    for (const release of panelPickWatches.values()) release();
    panelPickWatches.clear();

    // Clear processed panels
    processedPanels = new WeakSet();
    processedEnhancingPanels = new WeakSet();

    // Clear enhancement debounce
    if (enhancementDebounceTimeout) {
        clearTimeout(enhancementDebounceTimeout);
        enhancementDebounceTimeout = null;
    }

    // Alchemy: the panel watchers (each removes its own button), the observer and the data listeners
    if (alchemyDomObserverUnregister) {
        alchemyDomObserverUnregister();
        alchemyDomObserverUnregister = null;
    }
    if (alchemyDataHandler) {
        dataManager.off('items_updated', alchemyDataHandler);
        dataManager.off('actions_updated', alchemyDataHandler);
        alchemyDataHandler = null;
    }
    if (alchemyWhatIfUnsubscribe) {
        alchemyWhatIfUnsubscribe();
        alchemyWhatIfUnsubscribe = null;
    }
    for (const unwatch of alchemyPanelWatchers.values()) unwatch();
    alchemyPanelWatchers.clear();
    if (alchemyRefreshTimeout) {
        clearTimeout(alchemyRefreshTimeout);
        alchemyRefreshTimeout = null;
    }

    timerRegistry.clearAll();
    document.getElementById('mwi-next-material-style')?.remove();
}

/**
 * Process action panels - watch for input changes
 */
function processActionPanels() {
    const panels = document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]');
    panels.forEach((panel) => processActionPanel(panel));
}

/**
 * Attach to one action panel, once
 * @param {HTMLElement} panel - Action panel element
 */
function processActionPanel(panel) {
    if (processedPanels.has(panel)) {
        return;
    }

    // Find the input box using utility
    const inputField = findActionInput(panel);
    if (!inputField) {
        return;
    }

    // Mark as processed
    processedPanels.add(panel);

    // Attach input listeners using utility
    attachInputListeners(panel, inputField, (value) => {
        updateButtonForPanel(panel, value);
    });
    for (const [known, release] of panelPickWatches) {
        if (known.isConnected) continue;
        release();
        panelPickWatches.delete(known);
    }
    const redraw = () => {
        const input = findActionInput(panel);
        if (input) updateButtonForPanel(panel, input.value);
    };
    const releasePick = watchPanelLoadout(panel, redraw);
    const releaseSlot = watchUpgradeSlot(panel, redraw);
    panelPickWatches.set(panel, () => {
        releasePick();
        releaseSlot();
    });

    // Initial update if there's already a value
    performInitialUpdate(inputField, (value) => {
        updateButtonForPanel(panel, value);
    });
}

/**
 * Redraw the button of every open production, enhancing and Alchemy panel, once per burst of ledger changes.
 * @returns {void}
 */
function redrawPanelsForClaims() {
    if (panelRedrawQueued) return;
    panelRedrawQueued = true;
    queueMicrotask(() => {
        panelRedrawQueued = false;
        // Turned off in between: the panels are no longer this feature's
        if (!unsubscribePanelReservations) return;
        document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]').forEach((panel) => {
            const input = processedPanels.has(panel) && findActionInput(panel);
            if (input) updateButtonForPanel(panel, input.value);
        });
        document.querySelectorAll('[class*="SkillActionDetail_enhancingComponent"]').forEach((panel) => {
            if (processedEnhancingPanels.has(panel)) updateEnhancementButton(panel);
        });
        scheduleAlchemyUpdate();
    });
}

/**
 * Whether the button is offered: the setting is on and the game says this character can trade. A character that
 * cannot (game mode ironcow) has no market to buy the missing materials from, whatever Toolasha's own mode says.
 * @returns {boolean}
 */
function missingMaterialsButtonOn() {
    return Boolean(config.getSetting('actions_missingMaterialsButton')) && !isIronCowCharacter();
}

/**
 * Update button visibility and content for a panel based on input value
 * @param {HTMLElement} panel - Action panel element
 * @param {string} value - Input value (number of actions)
 */
function updateButtonForPanel(panel, value) {
    const numActions = parseInt(value) || 0;

    // Remove existing button and warning
    const existingButton = panel.querySelector('#mwi-missing-mats-button');
    if (existingButton) {
        existingButton.remove();
    }
    panel.querySelector('.mwi-artisan-shortfall-warning')?.remove();

    // Check setting early
    if (!missingMaterialsButtonOn()) {
        return;
    }

    const actionHrid = getActionHridFromPanel(panel);
    if (!actionHrid) {
        return;
    }

    const gameData = dataManager.getInitClientData();
    const actionDetail = gameData.actionDetailMap[actionHrid];
    if (!actionDetail) {
        return;
    }

    // Verify this is a production action
    if (!PRODUCTION_TYPES.includes(actionDetail.type)) {
        return;
    }

    // Check if action has input materials
    if (!actionDetail.inputItems || actionDetail.inputItems.length === 0) {
        return;
    }

    // Determine disabled state: no quantity entered (∞ parses to 0)
    let missingMaterials = [];
    let disabled = false;
    // The stack the panel's upgrade slot shows (null: empty slot), so the bill and the opened
    // marketplace bill count the piece the craft would really spend
    const slotLevel = upgradeLevelForPanel(panel, actionDetail.upgradeItemHrid);
    const loadoutId = pickedLoadoutId(panel);

    if (numActions <= 0) {
        disabled = true;
    } else {
        // Get missing materials using shared utility
        // Check if user wants to ignore queue (default: false, meaning we DO account for queue)
        const ignoreQueue = config.getSetting('actions_missingMaterialsButton_ignoreQueue') || false;
        const accountForQueue = !ignoreQueue; // Invert: ignoreQueue=false means accountForQueue=true
        missingMaterials = calculateMaterialRequirements(actionHrid, numActions, accountForQueue, {
            ownerId: RESERVATION_OWNER,
            upgradeItemLevel: slotLevel,
            loadoutId,
        });
        if (missingMaterials.length === 0) {
            disabled = true;
        }
    }

    // Create and insert button with actionHrid and numActions for live updates
    const button = createMissingMaterialsButton(missingMaterials, actionHrid, numActions, disabled, () =>
        handleMissingMaterialsClick(actionHrid, numActions, slotLevel, null, loadoutId)
    );

    // Find insertion point (beneath item requirements field)
    const itemRequirements = panel.querySelector('.SkillActionDetail_itemRequirements__3SPnA');
    if (itemRequirements) {
        itemRequirements.parentNode.insertBefore(button, itemRequirements.nextSibling);
    } else {
        // Fallback: insert at top of panel
        panel.insertBefore(button, panel.firstChild);
    }

    // Warn when a slotted Artisan Tea will run dry partway through this run: the
    // bill above assumes its discount for every craft, but the last several would
    // actually cost full price. Distinct from the tea being out of stock right
    // now — that case gets no discount at all, and required-materials.js already
    // says so.
    if (numActions > 0) {
        const shortfalls = artisanTeaShortfall(actionHrid, numActions, loadoutId);
        if (shortfalls.length > 0) {
            const warning = document.createElement('div');
            warning.className = 'mwi-artisan-shortfall-warning';
            warning.style.cssText = 'color:#f0a830; font-size:11px; text-align:center; padding:3px 0 1px 0;';
            warning.textContent = shortfalls
                .map(
                    (s) =>
                        `⚠ ${s.name} runs out after ~${formatWithSeparator(s.craftsSustained)} crafts — ` +
                        `${formatWithSeparator(s.shortfall)} of these will not get the discount`
                )
                .join(' ');
            button.insertAdjacentElement('afterend', warning);
        }
    }

    // Don't manipulate modal styling - let the game handle it
    // The modal will scroll naturally if content overflows
}

/**
 * Get action HRID from panel
 * @param {HTMLElement} panel - Action panel element
 * @returns {string|null} Action HRID or null
 */
function getActionHridFromPanel(panel) {
    return resolveDetailPanel(panel).actionHrid;
}

/**
 * Process existing enhancing panels on the page
 */
function processExistingEnhancingPanels() {
    const panels = document.querySelectorAll('[class*="SkillActionDetail_enhancingComponent"]');
    panels.forEach((panel) => processEnhancingPanel(panel));
}

/**
 * Process an enhancing panel - set up mutation watcher and create button
 * @param {HTMLElement} panel - Enhancing panel element
 */
function processEnhancingPanel(panel) {
    if (!panel || processedEnhancingPanels.has(panel)) {
        return;
    }

    processedEnhancingPanels.add(panel);

    // Watch for changes (item swap, level change, protection change) with debounce
    const unwatch = createMutationWatcher(
        panel,
        (mutations) => {
            // Ignore mutations caused by our own button insertion/removal
            const isOwnButton = mutations.every((m) => {
                const nodes = [...m.addedNodes, ...m.removedNodes];
                return (
                    nodes.length > 0 &&
                    nodes.every(
                        (n) => n.id === 'mwi-missing-mats-button' || n.id === CONTROLS_ID || n.id === PLAN_BOX_ID
                    )
                );
            });
            if (isOwnButton) return;

            if (enhancementDebounceTimeout) {
                clearTimeout(enhancementDebounceTimeout);
            }
            enhancementDebounceTimeout = setTimeout(() => {
                enhancementDebounceTimeout = null;
                updateEnhancementButton(panel);
            }, 500);
        },
        { childList: true, subtree: true, attributes: true }
    );
    enhancingPanelWatchers.push(unwatch);

    // Initial button creation (delay to let panel-observer set mwiItemHrid first)
    setTimeout(() => updateEnhancementButton(panel), 600);
}

/**
 * Get target enhancement level from UI input
 * @param {HTMLElement} panel - Enhancing panel element
 * @returns {number|null} Target level (1-20) or null if not found
 */
/**
 * Get repeat count from enhancement panel UI
 * @param {HTMLElement} panel - Enhancing panel element
 * @returns {number} Repeat count (defaults to 1 if not found)
 */
function getRepeatCountFromUI(panel) {
    const labels = Array.from(panel.querySelectorAll('*')).filter(
        (el) => el.textContent.trim() === 'Repeat' && el.children.length === 0
    );

    if (labels.length > 0) {
        const parent = labels[0].parentElement;
        const input = parent.querySelector('input[type="number"], input[type="text"]');
        if (input) {
            if (input.value === '∞') return null;
            const value = parseInt(input.value, 10);
            if (!isNaN(value) && value > 0) return value;
        }
    }

    return 1;
}

function getTargetLevelFromUI(panel) {
    // By the panel's structure as well as the English label, so a translated client reads it too
    const input = findEnhancingInput(panel, 'target');
    if (input && input.value) {
        const value = parseInt(input.value, 10);
        if (!isNaN(value) && value <= ENHANCEMENT_SOLVER_MAX_LEVEL) return Math.max(1, value);
    }

    return null;
}

/**
 * Update the missing materials button on an enhancement panel
 * @param {HTMLElement} panel - Enhancing panel element
 */
function updateEnhancementButton(panel) {
    // Remove the existing button; the adjust controls stay while they describe the same setup
    panel.querySelector('#mwi-missing-mats-button')?.remove();

    if (!missingMaterialsButtonOn()) {
        panel.querySelector(`#${CONTROLS_ID}`)?.remove();
        syncPlanSummaryBox(panel, null);
        return;
    }

    // Get item HRID (set by panel-observer.js)
    const itemHrid = panel.dataset.mwiItemHrid;
    if (!itemHrid) {
        panel.querySelector(`#${CONTROLS_ID}`)?.remove();
        syncPlanSummaryBox(panel, null);
        return;
    }

    // Get current and target levels
    // Only the running enhance of THIS item counts: another item's level says nothing here
    const startLevel = getCurrentEnhancementLevel(panel, itemHrid) ?? 0;
    const targetLevel = getTargetLevelFromUI(panel);
    if (targetLevel === null || targetLevel <= startLevel) {
        panel.querySelector(`#${CONTROLS_ID}`)?.remove();
        syncPlanSummaryBox(panel, null);
        return;
    }

    // Get protection settings from UI
    const protectionItemHrid = getProtectionItemFromUI(panel);
    const protectFromLevel = getProtectFromLevelFromUI(panel);
    const repeatCount = getRepeatCountFromUI(panel);

    // With no protection set, plan for the best one (setting on) or for none (setting off). The player's
    // own slot and Protect From Level are never replaced.
    let resolvedProtectFrom = protectFromLevel;
    let resolvedProtectionItem = protectionItemHrid;
    let autoProtection = false;
    let planNote = '';
    let plan = null;
    if (isProtectionUnset(protectionItemHrid, protectFromLevel)) {
        plan = resolveBestProtectionPlan(itemHrid, targetLevel, { startLevel });
        if (plan) {
            resolvedProtectFrom = plan.protectFrom;
            resolvedProtectionItem = plan.protectionItemHrid;
            autoProtection = true;
            // Worked out once the bill is: a mirror route's note carries what is held
            planNote = describeBestProtectionPlan(plan, !protectionItemHrid);
        } else {
            resolvedProtectFrom = 0;
        }
    }
    const mirrorRoute = plan?.route === 'mirror';
    // The player's own mirror in the slot: one action per level, nothing expected about it
    const mirrorSlot = protectionItemHrid === MIRROR_HRID;
    const runActions = mirrorSlot
        ? calculateEnhancementWholeAttempts(itemHrid, startLevel, targetLevel, protectFromLevel, MIRROR_HRID)
        : null;
    const limitToRun = (count) => (count === null || runActions === null ? count : Math.min(count, runActions));
    if (mirrorSlot) planNote = describeMirrorSlot(startLevel, targetLevel, protectFromLevel);

    // The whole attempts the bill covers untouched: the repeat count, else the expected attempts rounded up
    // A mirror route is several builds, not one run: it has no attempts figure to adjust
    const computedAttempts = mirrorRoute
        ? null
        : mirrorSlot
          ? limitToRun(repeatCount ?? runActions)
          : (repeatCount ?? calculateEnhancementWholeAttempts(itemHrid, startLevel, targetLevel, resolvedProtectFrom));

    // Any change to the setup the numbers describe resets the player's adjustments
    const key = [
        itemHrid,
        startLevel,
        targetLevel,
        resolvedProtectionItem,
        resolvedProtectFrom,
        mirrorRoute ? '' : repeatCount,
        plan?.route || '',
    ].join('|');
    let adjust = enhancementAdjustments.get(panel);
    if (!adjust || adjust.key !== key) {
        adjust = { key, attempts: null, copies: 1, computed: computedAttempts, render: null };
        enhancementAdjustments.set(panel, adjust);
        panel.querySelector(`#${CONTROLS_ID}`)?.remove();
    }
    // Controls outlive a refresh, so they read the current computed value and renderer from here
    adjust.computed = computedAttempts;
    adjust.limit = runActions;

    const strategyInfo =
        autoProtection && !mirrorRoute
            ? { protectFrom: resolvedProtectFrom, protectionItemHrid: resolvedProtectionItem }
            : null;

    const placeNode = (node) => {
        const itemRequirements = panel.querySelector('.SkillActionDetail_itemRequirements__3SPnA');
        if (itemRequirements) {
            itemRequirements.parentNode.insertBefore(node, itemRequirements.nextSibling);
        } else {
            const enhancementStats = panel.querySelector('#mwi-enhancement-stats');
            if (enhancementStats) {
                enhancementStats.parentNode.insertBefore(node, enhancementStats);
            } else {
                panel.appendChild(node);
            }
        }
    };

    // Build (or rebuild, after an adjustment) just the button from the current adjustments
    const renderButton = () => {
        panel.querySelector('#mwi-missing-mats-button')?.remove();
        const attempts = limitToRun(adjust.attempts ?? repeatCount);
        const missingMaterials = planRequirementLines(plan, {
            itemHrid,
            startLevel,
            targetLevel,
            protectionItemHrid: resolvedProtectionItem,
            protectFrom: resolvedProtectFrom,
            repeatCount: attempts,
            ownerId: RESERVATION_OWNER,
            copies: adjust.copies,
        });
        // The plan summary box shows the lines this bill buys, never its own count of them
        if (plan) {
            publishPlanBill(panel, {
                key: planBillKey(itemHrid, startLevel, targetLevel, plan),
                lines: missingMaterials,
                copies: adjust.copies,
            });
        }
        // A mirror route's note carries the steps and what is held, so it is worked out from this bill
        const noteNow = mirrorRoute
            ? describeBestProtectionPlan(
                  plan,
                  !protectionItemHrid,
                  summarizeBestProtectionPlan(plan, undefined, {
                      requirements: missingMaterials,
                      copies: adjust.copies,
                      ownerId: RESERVATION_OWNER,
                  })
              )
            : planNote;
        const button = createEnhancementMissingMaterialsButton(
            missingMaterials,
            itemHrid,
            startLevel,
            targetLevel,
            resolvedProtectionItem,
            resolvedProtectFrom,
            attempts,
            missingMaterials.length === 0,
            strategyInfo,
            {
                copies: adjust.copies,
                adjustedAttempts: adjust.attempts !== null,
                computedAttempts: adjust.computed,
                planNote: noteNow,
                plan,
            }
        );
        const controls = panel.querySelector(`#${CONTROLS_ID}`);
        if (controls) {
            controls.parentNode.insertBefore(button, controls.nextSibling);
        } else {
            placeNode(button);
        }
        // The box sits right before the button it shares its bill with
        syncPlanSummaryBox(panel, itemHrid);
    };

    adjust.render = renderButton;
    const controls = panel.querySelector(`#${CONTROLS_ID}`);
    if (!controls) {
        placeNode(createAdjustControls(adjust));
    } else {
        // Keep what the player is typing; refresh the prefill only when it is not theirs
        const attemptsInput = controls.querySelector('[data-mwi-adjust="attempts"]');
        if (attemptsInput && adjust.attempts === null && computedAttempts !== null) {
            attemptsInput.value = String(computedAttempts);
        }
    }
    renderButton();
}

/**
 * What a bill with the player's own Philosopher's Mirror in the slot assumes.
 * @param {number} startLevel - Current enhancement level
 * @param {number} targetLevel - Target enhancement level
 * @param {number} protectFromLevel - The panel's Protect From Level
 * @returns {string} Note for the button's tooltip
 */
function describeMirrorSlot(startLevel, targetLevel, protectFromLevel) {
    if (startLevel < 1) {
        return "A Philosopher's Mirror needs a copy one level lower, so the game does not run one on a +0 item.";
    }
    const note =
        "Philosopher's Mirror: each action raises one level and spends a mirror and a copy one level lower, with no materials.";
    const mirrorFrom = Math.max(1, protectFromLevel || 0);
    if (startLevel >= mirrorFrom) return note;
    const from = mirrorFrom < targetLevel ? `Below +${mirrorFrom} (Protect From)` : 'Below Protect From';
    return `${note} ${from} the attempts are ordinary ones that keep the mirror, counted as if none fail; a copy one level lower must still be held.`;
}

/**
 * Read a typed adjustment: a whole number of at least 1. Only a figure past {@link ADJUST_GUARD} is cut.
 * @param {string} raw - Input text
 * @param {number|null} [computed] - The automatic figure, which an edit never shrinks below
 * @returns {number|null} Whole number, or null when empty/unparseable/not finite
 */
function clampAdjustment(raw, computed = null) {
    if (raw === '' || raw === null || raw === undefined) return null;
    const value = Math.floor(Number(raw));
    if (!Number.isFinite(value)) return null;
    // An edit never shrinks an automatic figure that is itself past the guard
    return Math.max(1, Math.min(Math.max(ADJUST_GUARD, computed || 0), value));
}

/**
 * Build the attempts / copies row that sits above the Missing Mats button on an Enhancing panel
 * @param {{attempts: number|null, copies: number, computed: number|null, render: Function}} adjust - Per-panel
 *   adjustment state (mutated); computed and render are refreshed on every redraw
 * @returns {HTMLElement} Controls row
 */
function createAdjustControls(adjust) {
    const row = document.createElement('div');
    row.id = CONTROLS_ID;
    row.style.cssText = 'display: flex; align-items: center; gap: 8px; margin: 8px 0 0 0; flex-wrap: wrap;';

    const makeField = (field, labelText, title, initial) => {
        const label = document.createElement('label');
        label.style.cssText =
            'display: flex; align-items: center; gap: 4px; font-size: 11px; color: rgba(232, 236, 245, 0.6);';
        label.title = title;
        const text = document.createElement('span');
        text.textContent = labelText;
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.step = '1';
        input.dataset.mwiAdjust = field;
        input.value = initial === null || initial === undefined ? '' : String(initial);
        Object.assign(input.style, {
            background: 'rgba(0, 0, 0, 0.35)',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            borderRadius: '3px',
            color: '#e8ecf5',
            fontSize: '11px',
            padding: '2px 4px',
            // Room for ten digits and the spinner; the row wraps when two fields do not fit a phone
            width: '96px',
            maxWidth: '100%',
            boxSizing: 'border-box',
        });
        // Typing must not reach the game's hotkeys
        for (const type of ['keydown', 'keyup', 'keypress']) {
            input.addEventListener(type, (event) => event.stopPropagation());
        }
        label.append(text, input);
        return { label, input };
    };

    const attempts = makeField(
        'attempts',
        'Attempts',
        'Attempts to buy materials for, per copy. Resets when the item, target, protection or repeat changes.',
        adjust.attempts ?? adjust.computed
    );
    const copies = makeField(
        'copies',
        'Copies',
        'How many copies of the item to take to the target. Materials held count once against the total.',
        adjust.copies
    );

    attempts.input.addEventListener('input', () => {
        let value = clampAdjustment(attempts.input.value, adjust.computed);
        // A mirror run stops at the target, whatever is typed
        if (value !== null && Number.isFinite(adjust.limit)) value = Math.min(value, adjust.limit);
        // An empty box falls back to the computed attempts rather than buying for nothing
        adjust.attempts = value === adjust.computed ? null : value;
        adjust.render();
    });
    copies.input.addEventListener('input', () => {
        adjust.copies = clampAdjustment(copies.input.value) ?? 1;
        adjust.render();
    });
    // On blur show the clamped value the bill is actually using
    attempts.input.addEventListener('change', () => {
        attempts.input.value = String(adjust.attempts ?? adjust.computed ?? '');
    });
    copies.input.addEventListener('change', () => {
        copies.input.value = String(adjust.copies);
    });

    row.append(attempts.label, copies.label);
    return row;
}

/**
 * Create missing materials button for enhancement panels
 * @param {Array} missingMaterials - Array of missing material objects
 * @param {string} itemHrid - Item being enhanced
 * @param {number} startLevel - Current enhancement level
 * @param {number} targetLevel - Target enhancement level
 * @param {string|null} protectionItemHrid - Protection item HRID
 * @param {number} protectFromLevel - Protect from level
 * @param {boolean} disabled - Whether button should be disabled
 * @returns {HTMLElement} Button element
 */
function createEnhancementMissingMaterialsButton(
    missingMaterials,
    itemHrid,
    startLevel,
    targetLevel,
    protectionItemHrid,
    protectFromLevel,
    repeatCount,
    disabled,
    strategyInfo,
    adjustment = {}
) {
    const { copies = 1, adjustedAttempts = false, computedAttempts = null, planNote = '', plan = null } = adjustment;
    const mirrorRoute = plan?.route === 'mirror';
    const button = document.createElement('button');
    button.id = 'mwi-missing-mats-button';
    const notes = [];
    if (planNote) notes.push(planNote);
    if (mirrorRoute) {
        notes.push(
            'The mirror route builds several copies and joins them, so Repeat and Attempts do not apply; Copies does. What you hold counts toward each step.'
        );
    } else if (repeatCount === null && protectionItemHrid !== MIRROR_HRID) {
        notes.push(
            'Repeat is ∞: quantities cover the expected attempts to reach the target, rounded up to whole attempts.'
        );
    }
    if (mirrorRoute) {
        // Nothing more to say: the attempts figures are not part of this bill
    } else if (copies > 1) {
        const perCopy = repeatCount ?? computedAttempts;
        notes.push(
            `Quantities are for ${perCopy ?? '?'} attempts × ${copies} copies (attempts are per copy); what you hold counts once.`
        );
    } else if (adjustedAttempts) {
        notes.push(`Quantities are for ${repeatCount} attempts, as set in the Attempts box.`);
    }
    if (protectionItemHrid === MIRROR_HRID) {
        const unsold = missingMaterials.filter((line) => line.isTradeable === false && line.missing > 0);
        if (unsold.length) {
            const list = unsold.map((line) => `${line.itemName} ×${formatWithSeparator(line.missing)}`).join(', ');
            notes.push(`Not sold on the market: ${list}.`);
        }
    }
    const summary = describeMissingMaterials(missingMaterials, {
        note: notes.join('\n'),
        withTotal: true,
        priceOf: bundleBuyPriceOf(missingMaterials),
    });
    button.textContent = summary.label;
    // Nothing missing leaves the summary without a tooltip; a plan the player did not set still says what it assumed
    button.title = summary.title || (protectionItemHrid === MIRROR_HRID ? notes.join('\n') : planNote);
    button.disabled = disabled;
    button.style.cssText = `
        width: 100%;
        box-sizing: border-box;
        padding: 10px 16px;
        margin: 8px 0 16px 0;
        background: linear-gradient(180deg, rgba(91, 141, 239, 0.2) 0%, rgba(91, 141, 239, 0.1) 100%);
        color: #ffffff;
        border: 1px solid rgba(91, 141, 239, 0.4);
        border-radius: 8px;
        cursor: ${disabled ? 'default' : 'pointer'};
        font-size: 14px;
        font-weight: 600;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
        transition: all 0.2s ease;
        box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
        opacity: ${disabled ? '0.45' : '1'};
    `;

    if (!disabled) {
        button.addEventListener('mouseenter', () => {
            button.style.background =
                'linear-gradient(180deg, rgba(91, 141, 239, 0.35) 0%, rgba(91, 141, 239, 0.25) 100%)';
            button.style.borderColor = 'rgba(91, 141, 239, 0.6)';
            button.style.boxShadow = '0 3px 6px rgba(0, 0, 0, 0.3)';
        });

        button.addEventListener('mouseleave', () => {
            button.style.background =
                'linear-gradient(180deg, rgba(91, 141, 239, 0.2) 0%, rgba(91, 141, 239, 0.1) 100%)';
            button.style.borderColor = 'rgba(91, 141, 239, 0.4)';
            button.style.boxShadow = '0 2px 4px rgba(0, 0, 0, 0.2)';
        });

        button.addEventListener('click', async () => {
            await handleEnhancementMissingMaterialsClick(
                itemHrid,
                startLevel,
                targetLevel,
                protectionItemHrid,
                protectFromLevel,
                repeatCount,
                strategyInfo,
                copies,
                plan
            );
        });
    }

    return button;
}

/**
 * Handle enhancement missing materials button click
 * @param {Array} missingMaterials - Array of missing material objects
 * @param {string} itemHrid - Item being enhanced
 * @param {number} startLevel - Current enhancement level
 * @param {number} targetLevel - Target enhancement level
 * @param {string|null} protectionItemHrid - Protection item HRID
 * @param {number} protectFromLevel - Protect from level
 */
async function handleEnhancementMissingMaterialsClick(
    itemHrid,
    startLevel,
    targetLevel,
    protectionItemHrid,
    protectFromLevel,
    repeatCount,
    strategyInfo,
    copies = 1,
    plan = null
) {
    // Store context for live updates (already resolved values)
    storedEnhancementContext = {
        plan,
        itemHrid,
        startLevel,
        targetLevel,
        protectionItemHrid,
        protectFromLevel,
        repeatCount,
        strategyInfo,
        copies,
    };
    billGeneration++;
    storedUpgradeBaseAcquisition = null;
    storedClaimedBy = null;
    storedActionHrid = null;
    storedNumActions = 0;
    storedUpgradeItemLevel = 0;
    storedAlchemyContext = null;
    storedMaterialList = null;
    announceBillClosed();

    // Recalculate materials fresh (inventory may have changed since button was rendered)
    const freshMaterials = planRequirementLines(plan, {
        itemHrid,
        startLevel,
        targetLevel,
        protectionItemHrid,
        protectFrom: protectFromLevel,
        repeatCount,
        ownerId: RESERVATION_OWNER,
        copies,
    });

    // Open the marketplace, or the Tester shop, with a tab per material
    if (!(await openWhereBought(freshMaterials, strategyInfo))) return;

    // Enhancement bills use the same short-lived reservation as action bills.
    await claimOpenBill(freshMaterials);

    // Setup inventory listener for live updates
    setupInventoryListener();
}

/**
 * Items one alchemy action on this item consumes: its bulk multiplier, as the
 * profit calculator and the gold summary read it.
 * @param {string} itemHrid - Item HRID
 * @returns {number} Items per action, at least 1
 */
function alchemyItemsPerAction(itemHrid) {
    const bulk = Number(dataManager.getItemDetails(itemHrid)?.alchemyDetail?.bulkMultiplier);
    return Number.isFinite(bulk) && bulk >= 1 ? bulk : 1;
}

/**
 * Units of an unenhanced item the finite action queue will already consume: production inputs,
 * queued alchemy (its item and catalyst, named by stack hash) and queued enhancing (the item,
 * its per-attempt materials and its protection item), all tallied by `calculateQueuedMaterialsForAction`
 * so every bill subtracts the same queue. Infinite actions are skipped.
 * @param {string} itemHrid - Item HRID
 * @returns {{queued: number, queuedBy?: Object<string, number>}} Queued units, and which queued actions use them
 */
function queuedAlchemyInput(itemHrid) {
    return queuedFields(calculateQueuedMaterialsForAction(null), itemHrid);
}

/**
 * The queue's hold on one stack, as the fields a `materialsFromList` line carries.
 * @param {Map<string, number>} queue - From `calculateQueuedMaterialsForAction`
 * @param {string} key - `itemHrid`, or `itemHrid@level` above +0
 * @returns {{queued: number, queuedBy?: Object<string, number>}} The units, and which queued actions use them
 */
function queuedFields(queue, key) {
    const queued = queue.get(key) || 0;
    const queuedBy = queued > 0 ? queue.byAction?.(key) : null;
    return { queued, ...(queuedBy ? { queuedBy } : {}) };
}

/**
 * The what-if catalyst the profit display computed for exactly this item and tab, if any.
 * @param {string} itemHrid - The selected item
 * @param {string|null} actionType - The selected tab
 * @returns {{catalystHrid: string, successRate: number, keptShare: number}|null}
 */
function alchemyWhatIfCatalyst(itemHrid, actionType) {
    const result = getCatalystWhatIfResult();
    if (!result?.catalystHrid || result.itemHrid !== itemHrid || result.actionType !== actionType) return null;
    if (!(result.successRate > 0)) return null;
    // A success uses a catalyst up unless Conservation keeps it, as the panel's own catalyst line counts them
    const kept = Math.min(1, Math.max(0, Number(result.keptShare) || 0));
    return { catalystHrid: result.catalystHrid, successRate: result.successRate, keptShare: kept };
}

/**
 * The Alchemy panel's bill: the selected item, bulk multiplier times per action.
 *
 * Costed by `materialsFromList`, so it follows every rule the other bills do —
 * unenhanced copies in the bag only, bought-but-unclaimed units count, stock
 * another plan claimed is not this bill's. The coin fee is not a line: it
 * cannot be bought, and the panel's gold summary already shows it.
 *
 * A catalyst picked in the profit display's what-if is a second line. A catalyst
 * is consumed once per success, less the share Conservation keeps, so its count is
 * an estimate: Repeat × the what-if success rate × the share used up, rounded up. The equipped catalyst is not billed (as
 * upstream): the button sizes what the player asked to try.
 *
 * @param {{itemHrid: string, numActions: number, catalyst?: {catalystHrid: string, successRate: number}|null}} ctx
 *   What the panel is set to
 * @returns {Array<Object>} Material lines, or [] for no actions
 */
function alchemyMaterials(ctx) {
    const numActions = Math.max(0, Math.floor(Number(ctx?.numActions) || 0));
    if (!ctx?.itemHrid || numActions <= 0) return [];
    const ignoreQueue = config.getSetting('actions_missingMaterialsButton_ignoreQueue') || false;
    const lines = [
        {
            itemHrid: ctx.itemHrid,
            count: numActions * alchemyItemsPerAction(ctx.itemHrid),
            ...(ignoreQueue ? { queued: 0 } : queuedAlchemyInput(ctx.itemHrid)),
        },
    ];
    if (ctx.catalyst?.catalystHrid && ctx.catalyst.successRate > 0) {
        const catalystCount = Math.ceil(
            numActions * ctx.catalyst.successRate * (1 - (ctx.catalyst.keptShare || 0)) - 1e-9
        );
        // The queue tally already holds every queued use of the catalyst, as an item and as a catalyst
        const catalystQueued = ignoreQueue ? { queued: 0 } : queuedAlchemyInput(ctx.catalyst.catalystHrid);
        if (ctx.catalyst.catalystHrid === ctx.itemHrid) {
            // The item being alchemized is also the catalyst (a catalyst coinified or decomposed):
            // one stack feeds both roles, so it is one line, not two that each see the whole bag
            lines[0].count += catalystCount;
        } else {
            lines.push({ itemHrid: ctx.catalyst.catalystHrid, count: catalystCount, ...catalystQueued });
        }
    }
    return materialsFromList(lines, RESERVATION_OWNER);
}

/**
 * Watch one Alchemy panel: the selected item, the tab and the Repeat count all
 * redraw its button.
 *
 * Every mutation in the panel only schedules a redraw; the redraw itself does
 * nothing unless the bill it computes differs from the one on the button, so
 * the other Alchemy features that write into this panel cannot loop with it.
 *
 * @param {HTMLElement} panel - The alchemy component
 */
function processAlchemyPanel(panel) {
    if (!panel || alchemyPanelWatchers.has(panel)) return;

    for (const [tracked, unwatch] of alchemyPanelWatchers) {
        if (tracked.isConnected) continue;
        unwatch();
        alchemyPanelWatchers.delete(tracked);
    }

    const schedule = () => scheduleAlchemyUpdate();
    const observer = new MutationObserver(schedule);
    observer.observe(panel, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href', 'xlink:href'],
    });
    // The tab strip sits outside the component
    const tabContainer = document.querySelector('[class*="AlchemyPanel_tabsComponentContainer"]');
    if (tabContainer) {
        observer.observe(tabContainer, { attributes: true, attributeFilter: ['aria-selected'], subtree: true });
    }
    // Typing in Repeat, and the quick 1 / infinity buttons, which set it without an input event
    panel.addEventListener('input', schedule);
    panel.addEventListener('click', schedule);

    alchemyPanelWatchers.set(panel, () => {
        observer.disconnect();
        panel.removeEventListener('input', schedule);
        panel.removeEventListener('click', schedule);
        panel.querySelector(`#${ALCHEMY_BUTTON_ID}`)?.remove();
    });

    updateAlchemyButton(panel);
}

/**
 * Redraw every watched Alchemy panel's button, debounced.
 */
function scheduleAlchemyUpdate() {
    if (alchemyPanelWatchers.size === 0) return;
    if (alchemyRefreshTimeout) clearTimeout(alchemyRefreshTimeout);
    alchemyRefreshTimeout = setTimeout(() => {
        alchemyRefreshTimeout = null;
        for (const [panel, unwatch] of alchemyPanelWatchers) {
            if (!panel.isConnected) {
                unwatch();
                alchemyPanelWatchers.delete(panel);
                continue;
            }
            updateAlchemyButton(panel);
        }
    }, 100);
}

/**
 * Draw, redraw or remove the Alchemy panel's Missing Mats button.
 *
 * Gone when the setting is off, when no item is selected, and for an enhanced
 * selection (the bill counts +0 copies only). Disabled for an infinite or empty
 * Repeat count, as on the production panels.
 *
 * @param {HTMLElement} panel - The alchemy component
 */
function updateAlchemyButton(panel) {
    if (!panel?.isConnected) return;
    const existing = panel.querySelector(`#${ALCHEMY_BUTTON_ID}`);

    const selection = missingMaterialsButtonOn() ? readAlchemyPanelSelection(panel) : null;
    if (!selection?.itemHrid || selection.enhancementLevel > 0) {
        existing?.remove();
        return;
    }

    const input = panel.querySelector('[class*="maxActionCountInput"] input');
    // "∞" parses to 0: there is no count to buy for
    const numActions = parseInt(input?.value, 10) || 0;
    const ctx = {
        itemHrid: selection.itemHrid,
        actionType: selection.actionType,
        numActions,
        catalyst: alchemyWhatIfCatalyst(selection.itemHrid, selection.actionType),
    };
    const materials = numActions > 0 ? alchemyMaterials(ctx) : [];
    const disabled = numActions <= 0 || materials.length === 0;

    const stateKey = JSON.stringify([
        ctx,
        disabled,
        materials.map((m) => [m.itemHrid, m.required, m.have, m.queued, m.available, m.missing, m.reservedNote]),
    ]);
    if (existing?.dataset.mwiState === stateKey) return;

    const button = createMissingMaterialsButton(materials, null, numActions, disabled, () =>
        handleAlchemyMissingMaterialsClick(ctx)
    );
    button.id = ALCHEMY_BUTTON_ID;
    button.dataset.mwiState = stateKey;
    if (ctx.catalyst && button.title) {
        const kept = ctx.catalyst.keptShare > 0 ? ', less the share Conservation keeps' : '';
        button.title += `\nCatalyst count is an estimate: Repeat × the what-if success rate${kept}.`;
    }

    if (existing) {
        existing.replaceWith(button);
        return;
    }
    const anchor =
        panel.querySelector('.mwi-alchemy-gold-summary') ||
        panel.querySelector('[class*="SkillActionDetail_alchemyCosts"]');
    if (anchor) {
        anchor.after(button);
    } else {
        (panel.querySelector('[class*="SkillActionDetail_info"]') || panel).prepend(button);
    }
}

/**
 * Open the marketplace on the Alchemy panel's bill.
 * @param {{itemHrid: string, actionType: string|null, numActions: number, catalyst?: Object|null}} ctx - What
 *   the panel was set to, the what-if catalyst included as it was when clicked
 */
async function handleAlchemyMissingMaterialsClick(ctx) {
    billGeneration++;
    storedUpgradeBaseAcquisition = null;
    storedClaimedBy = null;
    storedActionHrid = null;
    storedNumActions = 0;
    storedEnhancementContext = null;
    storedMaterialList = null;
    storedUpgradeItemLevel = 0;
    storedAlchemyContext = { ...ctx };
    announceBillClosed();

    // Fresh: the bag may have moved since the button was drawn
    const freshMaterials = alchemyMaterials(storedAlchemyContext);
    if (!(await openWhereBought(freshMaterials))) return;
    await claimOpenBill(freshMaterials);
    setupInventoryListener();
}

/**
 * Create missing materials marketplace button
 * @param {Array} missingMaterials - Array of missing material objects
 * @param {string} actionHrid - Action HRID for recalculating materials
 * @param {number} numActions - Number of actions for recalculating materials
 * @param {boolean} disabled - Whether the button should be rendered in a disabled state
 * @param {Function|null} [onClick] - Opens a bill other than this action's (the Alchemy panel's)
 * @returns {HTMLElement} Button element
 */
function createMissingMaterialsButton(missingMaterials, actionHrid, numActions, disabled = false, onClick = null) {
    const button = document.createElement('button');
    button.id = 'mwi-missing-mats-button';
    const summary = describeMissingMaterials(missingMaterials);
    button.textContent = summary.label;
    button.disabled = disabled;
    button.title = disabled && numActions <= 0 ? 'Enter a quantity to check missing materials' : summary.title;
    button.style.cssText = `
        width: 100%;
        box-sizing: border-box;
        padding: 10px 16px;
        margin: 8px 0 16px 0;
        background: linear-gradient(180deg, rgba(91, 141, 239, 0.2) 0%, rgba(91, 141, 239, 0.1) 100%);
        color: #ffffff;
        border: 1px solid rgba(91, 141, 239, 0.4);
        border-radius: 8px;
        cursor: ${disabled ? 'default' : 'pointer'};
        font-size: 14px;
        font-weight: 600;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
        transition: all 0.2s ease;
        box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
        opacity: ${disabled ? '0.45' : '1'};
    `;

    if (!disabled) {
        // Hover effect
        button.addEventListener('mouseenter', () => {
            button.style.background =
                'linear-gradient(180deg, rgba(91, 141, 239, 0.35) 0%, rgba(91, 141, 239, 0.25) 100%)';
            button.style.borderColor = 'rgba(91, 141, 239, 0.6)';
            button.style.boxShadow = '0 3px 6px rgba(0, 0, 0, 0.3)';
        });

        button.addEventListener('mouseleave', () => {
            button.style.background =
                'linear-gradient(180deg, rgba(91, 141, 239, 0.2) 0%, rgba(91, 141, 239, 0.1) 100%)';
            button.style.borderColor = 'rgba(91, 141, 239, 0.4)';
            button.style.boxShadow = '0 2px 4px rgba(0, 0, 0, 0.2)';
        });

        // Click handler
        button.addEventListener('click', async () => {
            await (onClick ? onClick() : handleMissingMaterialsClick(actionHrid, numActions));
        });
    }

    return button;
}

/**
 * Handle missing materials button click
 * @param {Array} missingMaterials - Array of missing material objects
 * @param {string} actionHrid - Action HRID for recalculating materials
 * @param {number} numActions - Number of actions for recalculating materials
 */
async function handleMissingMaterialsClick(
    actionHrid,
    numActions,
    upgradeItemLevel = 0,
    upgradeBaseAcquisition = null,
    loadoutId = null,
    claimedBy = null
) {
    // Validate before changing the open bill. A rejected stale Watch route must
    // leave any existing shopping context and reservation untouched.
    const characterId = dataManager.getCurrentCharacterId?.();
    const acquisition = upgradeBaseAcquisition ? structuredClone(upgradeBaseAcquisition) : null;
    const level = upgradeItemLevel === null ? null : Math.max(0, Math.floor(Number(upgradeItemLevel) || 0));
    const ignoreQueue = config.getSetting('actions_missingMaterialsButton_ignoreQueue') || false;
    const accountForQueue = !ignoreQueue;
    const freshMaterials = calculateMaterialRequirements(actionHrid, numActions, accountForQueue, {
        ownerId: billOwners(claimedBy),
        upgradeItemLevel: level,
        upgradeBaseAcquisition: acquisition,
        loadoutId,
    });
    if (freshMaterials.some((line) => line.acquisitionUnavailable)) {
        const error = new Error('The owned base is no longer available. Refresh the Equipment Watch route.');
        error.code = 'BASE_UNAVAILABLE';
        throw error;
    }
    billGeneration++;
    storedActionHrid = actionHrid;
    storedNumActions = numActions;
    storedLoadoutId = loadoutId;
    storedUpgradeBaseAcquisition = acquisition;
    storedClaimedBy = claimedBy;
    storedEnhancementContext = null;
    storedMaterialList = null;
    storedAlchemyContext = null;
    storedUpgradeItemLevel = level;
    announceBillClosed();

    if (!(await openWhereBought(freshMaterials))) return;

    if (acquisition) {
        if (storedUpgradeBaseAcquisition !== acquisition || dataManager.getCurrentCharacterId?.() !== characterId)
            return;
        const current = calculateMaterialRequirements(actionHrid, numActions, accountForQueue, {
            ownerId: billOwners(claimedBy),
            upgradeItemLevel: level,
            upgradeBaseAcquisition: acquisition,
            loadoutId,
        });
        if (current.some((line) => line.acquisitionUnavailable)) {
            handleMarketplaceCleanup();
            const error = new Error('The owned base changed while opening the marketplace. Refresh this route.');
            error.code = 'BASE_UNAVAILABLE';
            throw error;
        }
    }
    await claimOpenBill(freshMaterials);
    if (
        acquisition &&
        (storedUpgradeBaseAcquisition !== acquisition || dataManager.getCurrentCharacterId?.() !== characterId)
    )
        return;

    // Setup inventory listener for live updates
    setupInventoryListener();
}

/**
 * Claim what the tabs now on screen are asking for, for as long as they are up.
 *
 * The REQUIRED totals rather than the shortfall: what is already in the bag for
 * this bill is spoken for too, and claiming only the missing part would leave
 * the rest looking free to every other plan.
 *
 * @param {Array<Object>} materials - The material lines the tabs were built from
 * @returns {Promise<boolean>} Whether a write landed
 */
async function claimOpenBill(materials) {
    // One bill, one claim: the card's, which outlives the tabs
    if (cardHoldsBill()) return release(RESERVATION_OWNER);
    return reserve(
        RESERVATION_OWNER,
        (materials || []).flatMap((material) => {
            const { itemHrid, enhancedCopies = [] } = material;
            const enhanced = enhancedCopies.reduce((sum, copies) => sum + copies.count, 0);
            return [
                // A crafted base's copies, each at the level it is held at
                ...enhancedCopies.map((copies) => ({ itemHrid, ...copies })),
                {
                    itemHrid,
                    // What a still-open credited order has delivered is this bill's stock too, though `required` is
                    // netted by the order and `have` already has those units taken off
                    count: material.required + (material.openFilled || 0) - enhanced,
                    enhancementLevel: material.enhancementLevel || 0,
                },
            ];
        }),
        // The craft the bill is for, and those made first for it: their own plans must not read this as
        // another plan's claim
        {
            label: 'Missing materials panel',
            actions: storedActionHrid
                ? [storedActionHrid, ...new Set(Object.values(plannedCraftsOf(storedUpgradeBaseAcquisition) || {}))]
                : [],
        }
    );
}

/**
 * Navigate to marketplace by simulating click on navbar
 * @returns {Promise<boolean>} True if successful
 */
async function openMarketplacePage() {
    // Find marketplace navbar button
    const navButtons = document.querySelectorAll('.NavigationBar_nav__3uuUl');
    const marketplaceButton = Array.from(navButtons).find((nav) => {
        const svg = nav.querySelector('svg[aria-label="navigationBar.marketplace"]');
        return svg !== null;
    });

    if (!marketplaceButton) {
        console.error('[MissingMats] Marketplace navbar button not found');
        return false;
    }

    // Simulate click
    marketplaceButton.click();

    // Wait for marketplace panel to appear
    return await waitForMarketplace();
}

/**
 * Wait for marketplace panel to appear
 * @returns {Promise<boolean>} True if marketplace appeared within timeout
 */
async function waitForMarketplace() {
    const maxAttempts = 50;
    const delayMs = 100;

    for (let i = 0; i < maxAttempts; i++) {
        // Check for marketplace panel by looking for tabs container
        const tabsContainer = visibleTabsContainer();
        if (tabsContainer) {
            // Verify it's the marketplace tabs (has "Market Listings" tab)
            const hasMarketListings = Array.from(tabsContainer.children).some((btn) =>
                btn.textContent.includes('Market Listings')
            );
            if (hasMarketListings) {
                return true;
            }
        }

        await new Promise((resolve) => {
            timerRegistry.scheduleTimeout(resolve, delayMs);
        });
    }

    console.error('[MissingMats] Marketplace did not open within timeout');
    return false;
}

/** Marks the Next control, so the badge refresh finds it */
const NEXT_ATTR = 'data-mwi-next-item';
/** On a tab while Next is pressing it */
const NEXT_PRESS_ATTR = 'data-mwi-next-press';

/** The beat a navigation takes before its order form's button is looked for, as the Consumables walk waits */
const NEXT_OPEN_DELAY_MS = 400;

/** One material line: the same item at another level is another line */
function tabLineKey(tab) {
    return `${tab.getAttribute('data-item-hrid')}@${Number(tab.getAttribute('data-enhancement-level')) || 0}`;
}

/** Tell the Next control of this row which item was just opened, so it goes on from there */
function noteOpenedTab(tab) {
    currentMaterialsTabs.find((entry) => entry.hasAttribute(NEXT_ATTR))?.noteOpened(tab);
}

/** How a line's `buyUnitsOnOrder` is said: with unclaimed units in it, they are not all on order */
function onOrderWords(uncollected) {
    return uncollected ? 'on order or waiting to be collected' : 'on order';
}

/**
 * Units of an item still on the way from the player's own buy orders, at exactly this level.
 *
 * Bought but unclaimed +0 units are already held stock on every bill; an enhanced line counts no unclaimed
 * units, so those are counted here.
 *
 * @param {string} itemHrid - Item
 * @param {number} level - Enhancement level
 * @param {Set} credited - Order ids the line's count was already netted by
 * @returns {{units: number, uncollected: number, orders: Array<{units: number, price: number}>}} `uncollected` is
 *   the part of `units` already bought; `orders` says which prices they were ordered at
 */
function buyUnitsOnOrder(itemHrid, level, credited) {
    let units = 0;
    let uncollected = 0;
    const orders = [];
    for (const listing of dataManager.getMarketListings?.() || []) {
        if (!listing || listing.isSell || listing.itemHrid !== itemHrid) continue;
        if ((Number(listing.enhancementLevel) || 0) !== level || credited.has(listing.id)) continue;
        let here = 0;
        if (level > 0) {
            here = Math.max(0, Math.floor(Number(listing.unclaimedItemCount) || 0));
            uncollected += here;
        }
        if (listing.status === '/market_listing_status/active') {
            here += Math.max(0, Math.floor(Number(listing.orderQuantity) - Number(listing.filledQuantity || 0)) || 0);
        }
        units += here;
        if (here > 0 && listing.price > 0) orders.push({ units: here, price: listing.price });
    }
    return { units, uncollected, orders };
}

/** Whether a window is really on screen: the game can leave an empty or unshown container behind */
function windowShowing() {
    return Array.from(document.querySelectorAll('[class*="Modal_modalContainer"]')).some(
        (modal) => modal.childElementCount > 0 && modal.getClientRects().length > 0
    );
}

/** Whether Next may open an order form: the Consumables walk's rule, asked again after every wait */
function nextFormShortcuts() {
    if (!config.getSetting('market_consumableBuyOpenRecommended') || isIronCowCharacter()) return null;
    return window.Toolasha?.Market?.marketplaceShortcuts || null;
}

/**
 * Which form the Consumables walk would open for this buy: Buy Now or a buy listing.
 * @returns {'instant'|'order'}
 */
function recommendedForm(itemHrid, level, count) {
    const prices = getItemPrices(itemHrid, level);
    const tunable = (key, fallback) => {
        const raw = Number(config.getSettingValue(key, fallback));
        return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
    };
    return buyStrategy({
        count,
        ask: Number(prices?.ask) > 0 ? Number(prices.ask) : null,
        bid: Number(prices?.bid) > 0 ? Number(prices.bid) : null,
        // A bill has no running-out clock
        secondsLeft: Infinity,
        maxSpreadPct: tunable('market_consumableBuyMaxSpreadPct', 2),
        minSavingCoins: tunable('market_consumableBuyMinSaving', 0),
        minOrderValue: tunable('market_consumableBuyMinOrderValue', 0),
        instantWithinHours: tunable('market_consumableBuyInstantWithinHours', 24),
    }).mode;
}

/**
 * Press the marketplace's own button that opens an order form. It opens the form and nothing more.
 *
 * An enhanced line takes Buy Now only: the amount is armed for the item, not the level, and a new buy listing
 * has not been seen to start at the level of the page it was opened from.
 * @returns {Promise<boolean>} False when no form was asked for
 */
async function openOrderForm(shortcuts, mode, level, isCancelled, isReady, instantOnly = false) {
    if (level > 0 && mode !== 'instant') return false;
    if (mode === 'instant') {
        try {
            await shortcuts.clickInstantActionButton('Buy', 3000, isCancelled, isReady);
            return true;
        } catch (error) {
            // An empty book has no Buy Now to take: a buy order, as the walk does
            if (error?.message === 'Cancelled' || isCancelled()) throw error;
            if (level > 0 || instantOnly) return false;
        }
    }
    await shortcuts.clickListingButton('+ New Buy Listing', 'Button_buy', 3000, isCancelled, isReady);
    return true;
}

/**
 * After a navigation to a line's item: wait a beat, then open its buy form, only on that item's own page at that
 * level.
 *
 * @param {Object} options
 * @param {string} options.itemHrid - The line's item
 * @param {number} options.level - The line's enhancement level
 * @param {Object|null} options.pageBefore - The marketplace page the press started on
 * @param {() => boolean} options.stopped - Whether the press is over: overtaken, the bill gone, a window up
 * @param {() => 'instant'|'order'} options.mode - Which form to open
 * @param {boolean} [options.instantOnly] - Never fall back to a buy listing
 * @returns {Promise<'opened'|'hand'|'over'>} `hand` when the player has to open the form
 */
async function openFormAfterNavigation({ itemHrid, level, pageBefore, stopped, mode, instantOnly = false }) {
    // Not on the module's timer registry: cleanup() clears that, and a house row's press would wait for good
    await new Promise((resolve) => setTimeout(resolve, NEXT_OPEN_DELAY_MS));
    const shortcuts = nextFormShortcuts();
    if (!shortcuts) return 'over';
    let reached = false;
    const shows = (current) => current?.itemHrid === itemHrid && current.enhancementLevel === level;
    // Overtaken, the bill gone, a window up, or a page that is neither this item's nor the one the press
    // started on: this press is over for good, so nothing opens by itself later
    let over = false;
    const isCancelled = () => {
        if (over || stopped()) over = true;
        else {
            const current = shortcuts.currentMarketItem();
            if (shows(current)) reached = true;
            else if (current) {
                const notCaughtUp =
                    current.itemHrid === pageBefore?.itemHrid &&
                    current.enhancementLevel === pageBefore.enhancementLevel;
                over = reached || !notCaughtUp;
            }
        }
        return over;
    };
    // The form is opened only on this item's own page at this level, never on whatever is still up
    const isReady = () => shows(shortcuts.currentMarketItem());
    if (isCancelled()) return 'over';
    try {
        const asked = await openOrderForm(shortcuts, mode(), level, isCancelled, isReady, instantOnly);
        return asked ? 'opened' : 'hand';
    } catch (error) {
        if (error?.message === 'Cancelled' || isCancelled()) return 'over';
        throw error;
    }
}

/** The order ids an item's bill lines were already netted by */
function creditedOrders(itemHrid) {
    return new Set(
        (storedMaterialList?.lines || [])
            .filter((line) => line.itemHrid === itemHrid)
            .flatMap((line) => (line.orderCredit?.orders || []).map((order) => order.id))
    );
}

/** The price terms of the open bill's lines for one item and level */
function lineTerms(itemHrid, level) {
    return mergeLineTerms(
        (storedMaterialList?.lines || []).filter(
            (line) => line.itemHrid === itemHrid && Math.floor(Number(line.enhancementLevel) || 0) === level
        )
    );
}

/** The prices a line's units are on order at, e.g. `15 at 990, 5 at 1` */
function orderPrices(orders) {
    return orders
        .map((order) => `${formatWithSeparator(order.units)} at ${formatWithSeparator(order.price)}`)
        .join(', ');
}

const COUNT_ORDERS_SETTING = 'actions_missingMaterialsButton_countOrders';

/** Lines whose orders the player switched off on the open bill, for the character who did it */
let ordersOff = { generation: -1, characterId: null, keys: new Set() };

/** The switched-off lines of the open bill: a new bill or another character starts with none */
function switchedOffLines() {
    const characterId = dataManager.getCurrentCharacterId?.();
    if (ordersOff.generation !== billGeneration || ordersOff.characterId !== characterId) {
        ordersOff = { generation: billGeneration, characterId, keys: new Set() };
    }
    return ordersOff.keys;
}

/** The setting "Count my open buy orders" */
function countOrdersSetting() {
    return config.getSetting(COUNT_ORDERS_SETTING, true) !== false;
}

/** Whether the open bill counts the open buy orders for one item and level */
function countsOrders(itemHrid, level) {
    return countOrdersSetting() && !switchedOffLines().has(`${itemHrid}@${level}`);
}

/** `buyUnitsOnOrder` with the open orders left out: what is already bought is the player's either way */
function uncollectedOnly(order) {
    return { ...order, units: order.uncollected };
}

/** Units of a credited order (one the bill was netted by) still to arrive */
function creditedOpenUnits(itemHrid, level) {
    if (level > 0) return 0;
    const credited = creditedOrders(itemHrid);
    return (dataManager.getMarketListings?.() || [])
        .filter((l) => l && credited.has(l.id) && l.status === '/market_listing_status/active')
        .reduce((sum, l) => sum + Math.max(0, Number(l.orderQuantity) - Number(l.filledQuantity || 0) || 0), 0);
}

/**
 * What the open bill's tabs count as on order for a line: the one answer every tab, press, Next and fill reads.
 * @returns {{units: number, uncollected: number, orders: Array<{units: number, price: number}>, uncounted: number}}
 *   `uncounted` is the open units left out because the setting or the line's switch says so
 */
function lineOrders(itemHrid, level) {
    const all = buyUnitsOnOrder(itemHrid, level, creditedOrders(itemHrid));
    if (countsOrders(itemHrid, level)) return { ...all, uncounted: 0 };
    const uncounted = all.units - all.uncollected + creditedOpenUnits(itemHrid, level);
    return { ...uncollectedOnly(all), uncounted };
}

/** A press on a tab's "on order" words: stop counting that line's orders, or count them again */
function toggleOrderCounting(material) {
    const keys = switchedOffLines();
    const key = `${material.itemHrid}@${material.enhancementLevel || 0}`;
    if (!keys.delete(key)) keys.add(key);
    updateTabsOnInventoryChange();
}

/** How a line's netted orders read against the bill: nothing, when they are not counted */
function lineCredit(line, level) {
    if (level > 0) return NO_CREDIT;
    if (line.orderCredit && !countsOrders(line.itemHrid, level)) {
        return { openFilled: 0, addBack: Math.max(0, Math.floor(Number(line.onOrder) || 0)) };
    }
    return orderCreditState(line.orderCredit);
}

/** Why a tab whose shortfall is all on order fills nothing; empty for any other tab */
function onOrderReason(tab) {
    const missing = Number(tab?.getAttribute('data-missing-quantity')) || 0;
    if (missing <= 0) return '';
    const itemHrid = tab.getAttribute('data-item-hrid');
    const level = Number(tab.getAttribute('data-enhancement-level')) || 0;
    const { units, uncollected, orders } = lineOrders(itemHrid, level);
    if (units < missing) return '';
    const prices = orders.length ? ` (${orderPrices(orders)})` : '';
    // Only the action bill's tabs carry the switch, and only an open order can be switched off
    const switchable = tab.querySelector?.('[data-mwi-order-switch]') ? ', or press "On order" to fill them' : '';
    return (
        `All ${formatWithSeparator(missing)} are ${onOrderWords(uncollected)}${prices}, so nothing was filled. ` +
        `Type an amount to order more${switchable}`
    );
}

/** A press that will fill nothing because of orders already out says so */
function sayIfOnOrder(tab) {
    const reason = onOrderReason(tab);
    if (reason) showToast(reason, { kind: 'info' });
}

/** A material line as its tab draws it: what is already on order, and the line's price terms */
function billTabMaterial(material) {
    const level = material.enhancementLevel || 0;
    const terms = lineTerms(material.itemHrid, level);
    const { units, uncollected, orders, uncounted } =
        material.missing > 0
            ? lineOrders(material.itemHrid, level)
            : { units: 0, uncollected: 0, orders: [], uncounted: 0 };
    const lineTitle = [describeLineTerms(terms), orders.length ? `Your buy orders: ${orderPrices(orders)}` : '']
        .filter(Boolean)
        .join('\n');
    return {
        ...material,
        orderedUnits: units,
        orderSwitch: countOrdersSetting() && (units > uncollected || uncounted > 0),
        ordersOff: countOrdersSetting() && uncounted > 0,
        lineTitle,
        ...(terms ? { unitPrice: terms.price, maxUnitPrice: terms.maxPrice } : {}),
    };
}

/** Units of a tab's line that are short and on no buy order of the player's */
function unorderedUnits(tab) {
    const missing = Number(tab?.getAttribute('data-missing-quantity')) || 0;
    if (missing <= 0) return 0;
    const itemHrid = tab.getAttribute('data-item-hrid');
    const level = Number(tab.getAttribute('data-enhancement-level')) || 0;
    return Math.max(0, missing - lineOrders(itemHrid, level).units);
}

/** A tab's `unorderedUnits` for as long as its bill and character are the open ones */
function billQuantity(tabRef) {
    const generation = billGeneration;
    const characterId = dataManager.getCurrentCharacterId?.();
    return () =>
        generation === billGeneration && dataManager.getCurrentCharacterId?.() === characterId
            ? unorderedUnits(tabRef.tab)
            : 0;
}

/**
 * Arm the buy form for one line. A line with a price or a maximum fills its own form, so that no other writer's
 * price or amount applies to it.
 * @param {{tab: HTMLElement|null}} [tabRef] - The line's tab, read for why nothing is filled
 */
function armLine(itemHrid, enhancementLevel, quantity, tabRef = null) {
    const terms = lineTerms(itemHrid, enhancementLevel);
    const generation = billGeneration;
    const characterId = dataManager.getCurrentCharacterId?.();
    const isCurrent = () => generation === billGeneration && dataManager.getCurrentCharacterId?.() === characterId;
    const line = { itemHrid, level: enhancementLevel };
    const tab = () =>
        tabRef?.tab || currentMaterialsTabs.find((entry) => tabLineKey(entry) === `${itemHrid}@${enhancementLevel}`);
    const nothingReason = () => (isCurrent() ? onOrderReason(tab()) : '');
    armedLine = { ...line, quantity };
    autofillManager.setPendingCalculation(quantity, {
        itemHrid,
        enhancementLevel,
        ...(terms?.claimsPrice
            ? {
                  fillForm: (modal) => fillBillForm(modal, { ...line, terms, quantity, isCurrent, nothingReason }),
              }
            : { onNothing: (modal) => noteNothingFilled(modal, { ...line, reason: nothingReason() }) }),
    });
}

/** A dismissed tab takes its arming with it */
function disarmDismissed(material) {
    if (armedLine?.itemHrid !== material.itemHrid || armedLine.level !== (material.enhancementLevel || 0)) return;
    autofillManager.clearPending(armedLine.quantity);
    armedLine = null;
}

/** A press on the tab of a line with terms: open the form the line asks for. Nothing inside it is pressed */
async function openLineForm({ tab, itemHrid, level, terms, pageBefore, quantity }) {
    const press = ++linePress;
    if (!nextFormShortcuts() || windowShowing() || !(quantity() > 0)) return;
    const mine = billGeneration;
    let overtaken = false;
    const onOtherClick = (event) => {
        if (tab.contains(event.target)) return;
        if (event.isTrusted || event.target?.closest?.('[role="tab"]')) overtaken = true;
    };
    document.addEventListener('click', onOtherClick, true);
    const name = dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
    const label = level > 0 ? `${name} +${level}` : name;
    try {
        const outcome = await openFormAfterNavigation({
            itemHrid,
            level,
            pageBefore,
            stopped: () =>
                overtaken ||
                !tab.isConnected ||
                press !== linePress ||
                mine !== billGeneration ||
                windowShowing() ||
                !(quantity() > 0),
            mode: () => terms.form || 'order',
            instantOnly: terms.form === 'instant',
        });
        if (outcome === 'hand') {
            showToast(`Open the buy form for ${label} by hand. Nothing was filled.`, { kind: 'warn' });
        }
    } catch (error) {
        console.error('[MissingMats] Opening a buy form failed:', error);
        showToast(`Could not open the buy form for ${label}. Open it by hand.`, { kind: 'warn' });
    } finally {
        document.removeEventListener('click', onOtherClick, true);
    }
}

/**
 * The "Next" control of a material row: each press opens the next item still short, by pressing that item's own
 * tab, arming what no open buy order will deliver, and opening the recommended buy form. It never presses anything
 * inside a form.
 *
 * Also used by the house panel's own row, through this module's published object.
 *
 * @param {Object} options
 * @param {HTMLElement} options.referenceTab - A native tab to clone, for the game's look
 * @param {() => HTMLElement[]} options.getTabs - The row's tabs, in row order
 * @param {string} options.owner - Tab owner, as the material tabs carry it
 * @param {() => boolean} options.isCurrent - Whether the bill this row was drawn for is still the open one
 * @param {(itemHrid: string, level: number, quantity: () => number) => void} options.arm - Arm the buy form's
 *   amount for one item at one level
 * @param {(quantity: () => number) => void} options.disarm - Disarm that amount if it is still the one armed, when
 *   the bill went away during a press
 * @param {(itemHrid: string) => Set} [options.creditedOrders] - Order ids the bill is already netted by
 * @param {(itemHrid: string, level: number) => Object|null} [options.lineTermsFor] - A line's price terms
 * @param {(itemHrid: string, level: number) => Object} [options.ordersFor] - What counts as on order for a line, as
 *   `buyUnitsOnOrder` answers. Left out, the player's buy orders under the "Count my open buy orders" setting
 * @returns {HTMLElement} The control, with `noteOpened(tab)` for the row's tab clicks
 */
export function createNextMaterialControl({
    referenceTab,
    getTabs,
    owner,
    isCurrent,
    arm,
    disarm,
    creditedOrders = () => new Set(),
    lineTermsFor = () => null,
    ordersFor = (itemHrid, level) => {
        const orders = buyUnitsOnOrder(itemHrid, level, creditedOrders(itemHrid));
        return countOrdersSetting() ? orders : uncollectedOnly(orders);
    },
}) {
    // The crafting plan's walk has a Next of its own on screen while it is buying
    addStyles(`html[data-mwi-walk-buying] [${NEXT_ATTR}] { display: none !important; }`, 'mwi-next-material-style');

    const control = referenceTab.cloneNode(true);
    control.setAttribute('data-mwi-custom-tab', 'true');
    control.setAttribute('data-mwi-tab-owner', owner);
    control.setAttribute(NEXT_ATTR, 'true');
    control.classList.remove('Mui-selected');
    control.setAttribute('aria-selected', 'false');
    control.setAttribute('tabindex', '0');
    Object.assign(control.style, {
        minHeight: '40px',
        minWidth: '0',
        maxWidth: '100%',
        flex: '0 1 auto',
        textTransform: 'none',
    });

    const body = document.createElement('div');
    body.style.cssText = 'display:flex; flex-direction:column; align-items:center; min-width:0; max-width:100%;';
    const line = document.createElement('div');
    line.style.cssText = 'display:flex; gap:4px; white-space:nowrap; max-width:100%;';
    const lead = document.createElement('span');
    const name = document.createElement('span');
    name.style.cssText = 'overflow:hidden; text-overflow:ellipsis; max-width:160px; min-width:0;';
    const count = document.createElement('span');
    line.append(lead, name, count);
    const note = document.createElement('div');
    note.style.cssText = 'font-size:0.75em; opacity:0.75; max-width:220px; white-space:normal;';
    body.append(line, note);
    const badge = control.querySelector('[class*="TabsComponent_badge"]');
    if (badge) badge.replaceChildren(body);
    else control.replaceChildren(body);

    let lastKey = null;
    let opens = 0;
    let busy = false;

    const lineName = (tab) => {
        const hrid = tab.getAttribute('data-item-hrid');
        const level = Number(tab.getAttribute('data-enhancement-level')) || 0;
        const base = dataManager.getItemDetails?.(hrid)?.name || hrid.split('/').pop().replace(/_/g, ' ');
        return level > 0 ? `${base} +${level}` : base;
    };

    const survey = () => {
        const all = getTabs().filter((tab) => tab.hasAttribute('data-item-hrid'));
        const lines = all
            .filter((tab) => tab.isConnected)
            .map((tab) => {
                const hrid = tab.getAttribute('data-item-hrid');
                const level = Number(tab.getAttribute('data-enhancement-level')) || 0;
                const missing = Number(tab.getAttribute('data-missing-quantity')) || 0;
                const { units: onOrder, uncollected } =
                    missing > 0 ? ordersFor(hrid, level) : { units: 0, uncollected: 0 };
                let status = 'todo';
                if (missing <= 0) status = 'have';
                else if (dataManager.getItemDetails?.(hrid)?.isTradable !== true) status = 'untradeable';
                else if (onOrder >= missing) status = 'ordered';
                return { tab, hrid, level, missing, onOrder, uncollected, status };
            });
        const todo = lines.filter((entry) => entry.status === 'todo');
        const start = all.findIndex((tab) => tabLineKey(tab) === lastKey);
        let next = null;
        for (let step = 1; step <= all.length && !next; step++) {
            const tab = all[(start + step) % all.length];
            next = todo.find((entry) => entry.tab === tab) || null;
        }
        return { lines, todo, next };
    };

    const refresh = (message = '') => {
        const { lines, todo, next } = survey();
        const named = (status) => lines.filter((entry) => entry.status === status).map((entry) => lineName(entry.tab));
        control.style.opacity = next ? '1' : '0.5';
        if (next) {
            lead.textContent = 'Next ▸';
            name.textContent = lineName(next.tab);
            count.textContent = `· ${todo.indexOf(next) + 1} of ${todo.length}`;
            const words = onOrderWords(next.uncollected);
            note.textContent =
                message || (next.onOrder > 0 ? `${formatWithSeparator(next.onOrder)} of these already ${words}` : '');
            const netted = next.onOrder
                ? `\n${formatWithSeparator(next.onOrder)} of these are already ${words}; Next fills the other ` +
                  `${formatWithSeparator(next.missing - next.onOrder)}.`
                : '';
            control.title = `Open ${lineName(next.tab)}. You press Buy or place the order yourself.${netted}`;
            return;
        }
        const untradeable = named('untradeable');
        lead.textContent = untradeable.length ? 'Nothing left to buy' : 'All set';
        name.textContent = '';
        count.textContent = '';
        note.textContent = message;
        control.title =
            [
                ['In hand', named('have')],
                [
                    lines.some((entry) => entry.status === 'ordered' && entry.uncollected)
                        ? 'On order or to collect'
                        : 'Buy order out',
                    named('ordered'),
                ],
                ['Not tradeable', untradeable],
            ]
                .filter(([, names]) => names.length)
                .map(([heading, names]) => `${heading}: ${names.join(', ')}`)
                .join('\n') || 'No items left on this row.';
    };

    const press = async () => {
        // Never navigate under an open form: the player may be filling it
        if (windowShowing()) {
            refresh('Close the open window first');
            return;
        }
        const { next } = survey();
        if (!next) {
            refresh();
            return;
        }
        busy = true;
        let message = '';
        const characterId = dataManager.getCurrentCharacterId?.();
        const gone = () =>
            !isCurrent() ||
            dataManager.getCurrentCharacterId?.() !== characterId ||
            !next.tab.isConnected ||
            !control.isConnected;
        // What is short and not on its way, as of the moment it is asked
        const unordered = () =>
            (Number(next.tab.getAttribute('data-missing-quantity')) || 0) - ordersFor(next.hrid, next.level).units;
        const quantity = () => (gone() ? 0 : Math.max(0, unordered()));
        // The player doing something else during the press: a click of theirs anywhere else, or any tab pressed.
        // The opener's own click is neither
        let overtaken = false;
        const onOtherClick = (event) => {
            if (control.contains(event.target)) return;
            if (event.isTrusted || event.target?.closest?.('[role="tab"]')) overtaken = true;
        };
        try {
            const pageBefore = nextFormShortcuts()?.currentMarketItem();
            // The item's own tab selects it; the mark keeps that click from opening a form of its own
            next.tab.setAttribute(NEXT_PRESS_ATTR, 'true');
            next.tab.click();
            next.tab.removeAttribute(NEXT_PRESS_ATTR);
            arm(next.hrid, next.level, quantity);
            document.addEventListener('click', onOtherClick, true);
            const mine = opens;
            refresh();
            if (!nextFormShortcuts()) return;
            const terms = lineTermsFor(next.hrid, next.level);
            try {
                const outcome = await openFormAfterNavigation({
                    itemHrid: next.hrid,
                    level: next.level,
                    pageBefore,
                    stopped: () => overtaken || gone() || opens !== mine || windowShowing() || unordered() <= 0,
                    mode: () =>
                        terms?.form ||
                        (terms?.claimsPrice ? 'order' : recommendedForm(next.hrid, next.level, unordered())),
                    instantOnly: terms?.form === 'instant',
                });
                if (outcome === 'hand') message = `Open the buy form for ${lineName(next.tab)} by hand`;
            } catch {
                showToast(
                    `Could not open the buy form for ${lineName(next.tab)}. The quantity is filled in, finish it by hand.`,
                    { kind: 'warn' }
                );
            }
        } catch (error) {
            console.error('[MissingMats] Next failed:', error);
        } finally {
            document.removeEventListener('click', onOtherClick, true);
            if (gone()) disarm(quantity);
            busy = false;
            refresh(message);
        }
    };

    blockHeldKey(control);
    control.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        // The second click of a double click is not a second press
        // Where no form opens, each quick press is a press of its own
        if (busy || (event.detail > 1 && nextFormShortcuts()) || !isCurrent()) return;
        press();
    });
    control.addEventListener('mouseenter', () => refresh());
    control.addEventListener('mwi-tabs-updated', () => refresh());
    control.noteOpened = (tab) => {
        lastKey = tabLineKey(tab);
        opens += 1;
    };
    refresh();
    return control;
}

/**
 * Build the click handler for a material tab.
 * Defined outside the loop to satisfy the no-loop-func lint rule.
 * @param {{ tab: HTMLElement|null }} tabRef - Holder updated to the tab element after creation
 * @returns {Function}
 */
function makeMaterialClickHandler(tabRef) {
    return (_e, mat) => {
        const level = mat.enhancementLevel || 0;
        // What is missing and on no buy order, read off the tab as the form fills. Armed for this tab's item:
        // the calculation persists on purpose, so without the item it would go on filling buy boxes long after
        // this tab is gone.
        const quantity = billQuantity(tabRef);
        const terms = lineTerms(mat.itemHrid, level);
        // The buy form's observer is otherwise only started with the action panel button
        if (terms) autofillManager.initialize?.();
        armLine(mat.itemHrid, level, quantity, tabRef);
        // Next opens nothing for a line that is all on order, so only a press of the tab itself says it
        if (!tabRef.tab?.hasAttribute(NEXT_PRESS_ATTR)) sayIfOnOrder(tabRef.tab);
        const pageBefore = terms ? nextFormShortcuts()?.currentMarketItem() : null;
        // A material is the unenhanced item; a bill line may name a level — a
        // piece of gear the Upgrade tab wants at +7 — and the listing to open
        // is that level's, not the +0 one underneath it
        navigateToMarketplace(mat.itemHrid, level);
        noteOpenedTab(tabRef.tab);
        // Next opens the form itself, and any press ends an earlier one
        if (!terms || tabRef.tab?.hasAttribute(NEXT_PRESS_ATTR)) linePress++;
        else openLineForm({ tab: tabRef.tab, itemHrid: mat.itemHrid, level, terms, pageBefore, quantity });
    };
}

/**
 * Whether a bill should be bought in the Tester shop: pricing is on, and the
 * shop sells at least one line of it.
 * @param {Array<{itemHrid: string}>} materials
 * @returns {boolean}
 */
function wantsTesterShop(materials) {
    if (!testerShopEnabled()) return false;
    return (materials || []).some(
        (material) => !material.ownedInput && !material.crafted && testerShopCoinCost(material?.itemHrid) > 0
    );
}

/**
 * One pinned material tab for the Tester strip (`createTesterShopTabs`, and a line added to an open bill).
 * @param {Object} material - Material object
 * @param {HTMLElement} testerTab - The selected Tester tab, to clone
 * @returns {HTMLElement} The tab, not yet in the strip
 */
function buildTesterMaterialTab(material, testerTab) {
    const sold = testerShopCoinCost(material.itemHrid) > 0;
    const tabRef = { tab: null };
    const handler = sold
        ? (_e, mat) => {
              // Stay in the Tester tab and narrow it to this item — and
              // only then arm the quantity: selecting a game tab is what
              // clears an armed quantity (the strip's own listener)
              findTesterTab()?.click();
              setShopFilter(mat.itemName);
              // Armed for this line's item, as the marketplace strip's tabs
              // are: the calculation persists on purpose, so unscoped it
              // went on filling every later buy box, for any item. A dialog
              // that names no item (the Shop's own, when it draws no item
              // icon) still fills — see modalItemHrid.
              const quantity = billQuantity(tabRef);
              armedLine = { itemHrid: mat.itemHrid, level: mat.enhancementLevel || 0, quantity };
              autofillManager.setPendingCalculation(quantity, { itemHrid: mat.itemHrid });
              sayIfOnOrder(tabRef.tab);
          }
        : makeMaterialClickHandler(tabRef);
    const tab = createMaterialTab(billTabMaterial(material), testerTab, handler, {
        owner: TAB_OWNER,
        onToggleOrders: toggleOrderCounting,
        onDismiss: () => disarmDismissed(material),
    });
    tab.setAttribute('data-enhancement-level', String(material.enhancementLevel || 0));
    tabRef.tab = tab;
    tab.setAttribute('data-tester-sold', sold ? 'true' : 'false');
    tab.setAttribute('data-item-name', material.itemName || '');
    if (!sold) tab.title = 'Not sold in the Tester shop — opens the marketplace';
    return tab;
}

/**
 * One pinned material tab for the marketplace strip (`createMissingMaterialTabs`, and a line added to an open bill).
 * @param {Object} material - Material object
 * @param {HTMLElement} referenceTab - A native tab to clone
 * @returns {HTMLElement} The tab, not yet in the strip
 */
function buildMarketplaceMaterialTab(material, referenceTab) {
    const tabRef = { tab: null };
    const tab = createMaterialTab(billTabMaterial(material), referenceTab, makeMaterialClickHandler(tabRef), {
        owner: TAB_OWNER,
        onToggleOrders: toggleOrderCounting,
        // The tab is still in the row while this runs
        onDismiss: () => {
            disarmDismissed(material);
            queueMicrotask(() =>
                currentMaterialsTabs
                    .find((entry) => entry.hasAttribute(NEXT_ATTR))
                    ?.dispatchEvent(new Event('mwi-tabs-updated'))
            );
        },
    });
    tab.setAttribute('data-enhancement-level', String(material.enhancementLevel || 0));
    tabRef.tab = tab;
    return tab;
}

/**
 * Pin the missing-material tabs into the Shop's Tester strip.
 *
 * Same tabs, same live badges, same dismiss — a click filters the shop to the
 * item and arms the buy dialog with what is still missing. A line the shop
 * does not sell keeps the marketplace as its click, and says so.
 *
 * @param {Array<Object>} missingMaterials - Material objects
 * @param {HTMLElement} testerTab - The selected Tester tab, to clone
 */
function createTesterShopTabs(missingMaterials, testerTab) {
    const tabsContainer = testerTab?.parentElement;
    if (!tabsContainer) {
        console.error('[MissingMats] Tester tab strip not found');
        return false;
    }
    removeMaterialTabs({ owner: TAB_OWNER });
    currentMaterialsTabs.length = 0;
    tabsContainer.style.flexWrap = 'wrap';

    attachRegularTabClearListener(tabsContainer, () => autofillManager.clearQuantity());

    // One tab per item and level: a charm's input row and upgrade row are one purchase
    for (const material of mergeMaterialsByItem(missingMaterials)) {
        if (material.ownedInput || material.crafted || material.acquisition?.kind.startsWith('owned')) continue;
        const tab = buildTesterMaterialTab(material, testerTab);
        insertTabInOrder(tabsContainer, tab, 'material');
        currentMaterialsTabs.push(tab);
    }

    const preparation = createBasePreparationIndicator(missingMaterials);
    if (preparation) {
        insertTabInOrder(tabsContainer, preparation, 'material');
        currentMaterialsTabs.push(preparation);
    }

    // One press, one purchase: the next line still short, bought for what it
    // is short of. Pressed again, the line after it
    const control = createBuyNextControl();
    insertTabInOrder(tabsContainer, control, 'material');
    currentMaterialsTabs.push(control);

    // One click, every pinned line gone — already on the Tester tab, which is
    // its own "normal view", so nothing to navigate back to
    const clearAllControl = createClearAllTabsControl(testerTab, () => handleClearAllClick(false), {
        owner: TAB_OWNER,
    });
    insertTabInOrder(tabsContainer, clearAllControl, 'close-all');
    currentMaterialsTabs.push(clearAllControl);
    return true;
}
/**
 * The "Buy next" control for the Tester strip.
 *
 * Each press buys exactly one thing: the first pinned line the shop sells
 * that is still short, for the amount it is short of — the shop is filtered
 * to it, its card opened, the quantity typed, Buy pressed. One press is one
 * purchase, so holding the button down does nothing and a line that did not
 * buy (no card, no dialog) is simply the next press's line again. The badges
 * refresh off the inventory as the purchases land, which is what moves the
 * press on to the next line.
 *
 * @returns {HTMLElement}
 */
function createBuyNextControl() {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('data-mwi-custom-tab', 'true');
    button.setAttribute('data-mwi-tab-owner', TAB_OWNER);
    button.setAttribute('data-mwi-buy-next', 'true');
    button.style.cssText =
        'display:inline-flex; align-items:center; gap:6px; margin:4px 8px; padding:4px 10px; font-size:12px; ' +
        'border:1px solid #4caf50; border-radius:4px; background:rgba(76,175,80,0.12); color:#8bc34a; cursor:pointer; ' +
        'font-family:inherit; white-space:nowrap;';
    const label = document.createElement('span');
    label.textContent = 'Buy next ▸';
    const note = document.createElement('span');
    note.style.cssText = 'color:#aaa; font-size:11px;';
    button.append(label, note);
    button.title =
        'Buys the next pinned line the Tester shop sells, for what you are still short of — one purchase per press. ' +
        'Press again for the line after it.';

    let busy = false;
    const refreshNote = () => {
        const next = nextBuyableTab();
        note.textContent = next
            ? `${next.getAttribute('data-item-name')} × ${unorderedUnits(next)}`
            : 'nothing left to buy';
    };
    refreshNote();
    button.addEventListener('mouseenter', refreshNote);
    // The badges move as purchases land; the note follows them
    button.addEventListener('mwi-tabs-updated', refreshNote);

    blockHeldKey(button);
    button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        const tab = nextBuyableTab();
        if (!tab) {
            note.textContent = 'nothing left to buy';
            return;
        }
        busy = true;
        const name = tab.getAttribute('data-item-name') || '';
        const quantity = unorderedUnits(tab);
        note.textContent = `buying ${name} × ${quantity}…`;
        // The flow below waits on the game for seconds. A bill closed, replaced or switched to another character in
        // that time, or a purchase that already covered the line, must not still press Buy for the old figure.
        const generation = billGeneration;
        const characterId = dataManager.getCurrentCharacterId?.();
        const stillWanted = () =>
            generation === billGeneration &&
            dataManager.getCurrentCharacterId?.() === characterId &&
            document.body.contains(tab) &&
            unorderedUnits(tab) >= quantity;
        try {
            const outcome = await buyOneFromTesterShop(name, quantity, stillWanted);
            note.textContent = outcome.ok ? `bought ${name} × ${quantity}` : `${name}: ${outcome.reason}`;
        } catch (error) {
            console.error('[MissingMats] Buy next failed:', error);
            note.textContent = `${name}: failed`;
        } finally {
            busy = false;
            // The arming buyOneFromTesterShop sets is a bare constant, for the
            // one dialog this press opens. Left standing it filled that count
            // into every later buy box, for any item — it cannot be scoped to
            // the item (the flow has only the shop's display name), so it ends
            // with the press.
            autofillManager.clearQuantity();
            timerRegistry.scheduleTimeout(refreshNote, 1500);
        }
    });
    return button;
}

/** The first pinned tab the shop sells that is still short */
function nextBuyableTab() {
    return (
        currentMaterialsTabs.find(
            (tab) =>
                tab.getAttribute('data-tester-sold') === 'true' &&
                unorderedUnits(tab) > 0 &&
                document.body.contains(tab)
        ) || null
    );
}

/**
 * The shop card for an item, on screen.
 *
 * The game's own card class first (`ShopPanel_shopItem`); failing that, the
 * deepest visible element whose text reads as a card — the item name first,
 * a coin price last — since a filtered shop holds the card inside several
 * containers that carry the very same text.
 *
 * @param {string} itemName - As the shop names it
 * @returns {HTMLElement|null}
 */
function findShopCard(itemName) {
    const wanted = String(itemName || '')
        .trim()
        .toLowerCase();
    if (!wanted) return null;
    // The whole name, then straight into the price — "Lumber" must not read
    // "Lumberjack's Top 3,500,000 Coin" as its card
    const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cardText = new RegExp(`^${escaped}\\s*[\\d,.]+\\s*coins?$`);
    const reads = (el) => cardText.test((el.textContent || '').trim().toLowerCase());
    // The card class, not the `shopItems` container that also matches the
    // substring — the token is followed by its hash
    const card = Array.from(document.querySelectorAll('[class*="ShopPanel_shopItem"]')).find(
        (el) => /(^|\s)ShopPanel_shopItem__/.test(el.className || '') && el.offsetParent !== null && reads(el)
    );
    if (card) return card;

    let best = null;
    for (const el of document.querySelectorAll('div, button, span')) {
        if (el.offsetParent === null || !reads(el)) continue;
        // Equal text means nested containers: keep the deepest one
        if (!best || (el.textContent || '').trim().length <= (best.textContent || '').trim().length) best = el;
    }
    return best;
}

/**
 * Buy one pinned line from the Tester shop: filter, open its card, type the
 * quantity, press Buy. Resolves when the dialog is gone or a step could not be
 * found.
 *
 * @param {string} itemName - The item, as the shop names it
 * @param {number} quantity - How many
 * @param {() => boolean} [stillWanted] - Checked before the quantity is typed and again before Buy is pressed;
 *   false stops the flow with the dialog left open
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function buyOneFromTesterShop(itemName, quantity, stillWanted = () => true) {
    const wait = (ms) =>
        new Promise((resolve) => {
            timerRegistry.scheduleTimeout(resolve, ms);
        });
    if (!(quantity > 0)) return { ok: false, reason: 'nothing short' };

    findTesterTab()?.click();
    await wait(100);
    setShopFilter(itemName);
    // Armed after the tab click, which would have cleared it: the quantity we
    // are about to type is what any buy dialog should carry, including one
    // the game opens from this card
    autofillManager.setPendingCalculation(() => quantity);

    let card = null;
    for (let i = 0; i < 20 && !card; i++) {
        await wait(100);
        card = findShopCard(itemName);
    }
    if (!card) return { ok: false, reason: 'not found in the shop' };
    // The game ignores a plain synthetic click on many of its elements; go
    // through React's own handler first
    clickThroughReact(card, { reactFirst: true });

    let modal = null;
    for (let i = 0; i < 20 && !modal; i++) {
        await wait(100);
        // Fixed-position: `offsetParent` is null even when shown, so the box
        // on screen is the test
        modal = Array.from(document.querySelectorAll('[class*="Modal_modalContainer"]')).find(
            (el) => el.getClientRects().length > 0 && /quantity/i.test(el.textContent || '')
        );
    }
    if (!modal) return { ok: false, reason: 'no buy dialog' };
    if (!stillWanted()) return { ok: false, reason: 'the list changed, nothing bought' };

    // The Quantity box, not the Enhancement Level box an equipment dialog
    // puts first — the same label-reading the marketplace autofill does
    const input = findQuantityInput(modal);
    if (!input) return { ok: false, reason: 'no quantity box' };
    setReactInputValue(input, String(quantity), { dispatchInput: true, dispatchChange: true });
    await wait(150);

    const buy = Array.from(modal.querySelectorAll('button')).find((b) => /^\s*buy\s*$/i.test(b.textContent || ''));
    if (!buy) return { ok: false, reason: 'no Buy button' };
    // Disabled is the dialog refusing the order (a level out of range, more
    // than you can pay); pressing it would do nothing, so say why instead
    for (let i = 0; i < 10 && buy.disabled; i++) await wait(100);
    if (buy.disabled) return { ok: false, reason: 'Buy is disabled in the dialog' };
    if (!stillWanted()) return { ok: false, reason: 'the list changed, nothing bought' };
    // A plain .click() closes the dialog without buying — the game's handler
    // wants the real event path; React's own handler first, like the card
    clickThroughReact(buy, { reactFirst: true });

    // The dialog closing is the purchase going through; the inventory update
    // behind it is what moves the badge
    for (let i = 0; i < 20; i++) {
        await wait(100);
        if (!document.body.contains(modal) || modal.getClientRects().length === 0) break;
    }
    return { ok: true };
}

/**
 * Open whatever a bill is bought from: the Tester shop when it is priced in
 * and sells some of it, the marketplace otherwise — and draw the tabs there.
 *
 * @param {Array<Object>} materials - Material objects for the tabs
 * @param {Object|null} [strategyInfo] - Enhancement protection strategy, marketplace only
 * @returns {Promise<boolean>} Whether a page opened and tabs were drawn
 */
async function openWhereBought(materials, strategyInfo = null) {
    // An earlier bill's arming, its price terms with it, does not carry over
    autofillManager.clearQuantity();
    const generation = billGeneration;
    const characterId = dataManager.getCurrentCharacterId?.();
    const isCurrent = () => generation === billGeneration && dataManager.getCurrentCharacterId?.() === characterId;
    if (wantsTesterShop(materials)) {
        const testerTab = await openTesterShopPage();
        if (!isCurrent()) return false;
        if (testerTab) {
            return createTesterShopTabs(materials, testerTab);
        }
        // The shop could not be reached: the marketplace is still a place to buy
    }

    const success = await openMarketplacePage();
    if (!isCurrent()) return false;
    if (!success) {
        console.error('[MissingMats] Failed to navigate to marketplace');
        return false;
    }
    await new Promise((resolve) => {
        timerRegistry.scheduleTimeout(resolve, 200);
    });
    if (!isCurrent()) return false;
    return createMissingMaterialTabs(materials, strategyInfo);
}

/** Crafts named at once in the words above a bill; the rest follow as these are done, and are in its hover text */
const CRAFTS_NAMED = 3;

/** The words above a bill: a tab row keeps its text on one line, so these say to wrap, inside a phone's screen */
const PREPARATION_STYLE =
    'padding: 6px 12px; color: #ffc75f; font-size: 12px; box-sizing: border-box; min-width: 0; ' +
    'max-width: min(420px, 100%, calc(100vw - 48px)); white-space: normal; overflow-wrap: anywhere;';

/**
 * Every craft an open bill's plan makes itself, each item to its action.
 * @param {Object|null} acquisition - The open bill's descriptor
 * @returns {Object<string, string>|null} Null when the list buys everything as it stands
 */
function plannedCraftsOf(acquisition) {
    if (!acquisition?.baseCrafts && !acquisition?.inputCrafts) return null;
    return { ...acquisition.inputCrafts, ...acquisition.baseCrafts };
}

/**
 * What is left to craft before the bill's own craft, in order.
 * @param {Array<Object>} materials - The bill's lines
 * @param {number} [limit] - Most crafts to name
 * @returns {string}
 */
function craftFirstText(materials, limit = Infinity) {
    const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
    const steps = materials.find((line) => line.craftSteps)?.craftSteps || [];
    if (!steps.length) return 'Nothing left to craft first. ';
    const named = steps.slice(0, limit).map((step) => `${formatWithSeparator(step.count)} × ${nameOf(step.itemHrid)}`);
    const rest = steps.length - named.length;
    const more = rest > 0 ? `, and ${rest} more` : '';
    return `Craft first: ${named.join(', then ')}${more}. `;
}

/**
 * The line of a base the bill's own plan crafts.
 * @param {Array<Object>} materials - The bill's lines
 * @returns {Object|undefined}
 */
function craftedBaseLine(materials) {
    return materials?.find((line) => line.crafted && line.isUpgradeItem);
}

/**
 * The required enhancement stage is not a ready-to-craft base, even after its inputs are bought.
 * @param {Array<Object>} materials - The bill's lines
 * @returns {HTMLElement|null} Null when the base needs no word
 */
function createBasePreparationIndicator(materials) {
    const acquisition = storedUpgradeBaseAcquisition;
    if (!acquisition && storedMaterialList?.ownedInputs?.length) {
        const indicator = document.createElement('div');
        indicator.dataset.mwiCustomTab = 'true';
        indicator.dataset.mwiTabOwner = TAB_OWNER;
        indicator.dataset.ownedInputs = 'true';
        indicator.style.cssText = PREPARATION_STYLE;
        indicator.textContent =
            'Use owned: ' +
            storedMaterialList.ownedInputs
                .map((input) => {
                    const name = dataManager.getItemDetails(input.itemHrid)?.name || input.itemHrid.split('/').pop();
                    return `${input.count} × ${name} +${input.enhancementLevel || 0}`;
                })
                .join(', ') +
            '. These inputs are consumed, not sold.';
        return indicator;
    }
    if (!acquisition) return null;
    const enhancing = acquisition.kind.endsWith('-enhance');
    const crafts = plannedCraftsOf(acquisition);
    if (!enhancing && !crafts && !acquisition.kind.startsWith('owned')) return null;
    const indicator = document.createElement('div');
    indicator.dataset.mwiCustomTab = 'true';
    indicator.dataset.mwiTabOwner = TAB_OWNER;
    indicator.dataset.basePreparation = 'true';
    indicator.style.cssText = PREPARATION_STYLE;
    indicator.textContent = basePreparationText(acquisition, materials);
    if (crafts) indicator.title = craftFirstText(materials);
    return indicator;
}

/**
 * What the open bill's base needs before the craft, in words.
 * @param {Object} acquisition - The open bill's base
 * @param {Array<Object>} materials - The bill's lines
 * @returns {string}
 */
function basePreparationText(acquisition, materials) {
    const enhancing = acquisition.kind.endsWith('-enhance');
    const name = acquisition.itemHrid
        ? dataManager.getItemDetails(acquisition.itemHrid)?.name || acquisition.itemHrid.split('/').pop()
        : '';
    const owned = acquisition.kind.startsWith('owned');
    const crafts = plannedCraftsOf(acquisition);
    let words = crafts ? craftFirstText(materials, CRAFTS_NAMED) : '';
    if (acquisition.baseCrafts) {
        if (acquisition.targetLevel > (craftedBaseLine(materials)?.heldLevel || 0))
            words += `Enhance the ${name} to +${acquisition.targetLevel}. `;
    } else if (enhancing) {
        words += `${owned ? 'Use owned' : 'Buy'} ${name} +${acquisition.startLevel}; enhance to +${acquisition.targetLevel} before crafting. `;
    } else if (owned) words += `Use owned ${name} +${acquisition.startLevel} for this craft. `;
    if (owned) words += 'Unequip first if worn. ';
    if (crafts) {
        const finish = acquisition.enhanceTo > 0 ? ` and enhance it to +${acquisition.enhanceTo}` : '';
        words += `Then craft ${dataManager.getActionDetails(storedActionHrid)?.name || 'the upgrade'}${finish}. `;
    }
    if (enhancing) {
        const protection =
            dataManager.getItemDetails(acquisition.protectionItemHrid)?.name || acquisition.protectionItemHrid;
        words +=
            acquisition.protectFrom > 0
                ? `Protection: ${protection} from +${acquisition.protectFrom}.`
                : 'No protection in this estimate.';
    }
    return words;
}

/**
 * Create a strategy indicator element for the marketplace tab row
 * @param {Object} strategyInfo - Auto-calculated protection strategy
 * @returns {HTMLElement}
 */
function createStrategyIndicator(strategyInfo) {
    const indicator = document.createElement('div');
    indicator.setAttribute('data-mwi-custom-tab', 'true');
    indicator.setAttribute('data-mwi-tab-owner', TAB_OWNER);
    indicator.style.cssText = `
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 12px;
        font-size: 12px;
        color: #aaa;
        white-space: nowrap;
    `;

    if (strategyInfo.protectFrom === 0) {
        indicator.textContent = 'No protection needed';
    } else {
        // Get item sprite URL from existing DOM
        const spriteUse = document.querySelector('use[href*="items_sprite"]');
        if (spriteUse && strategyInfo.protectionItemHrid) {
            const spriteUrl = spriteUse.getAttribute('href').split('#')[0];
            const iconName = strategyInfo.protectionItemHrid.split('/').pop();
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('width', '20');
            svg.setAttribute('height', '20');
            svg.style.flexShrink = '0';
            const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
            use.setAttribute('href', `${spriteUrl}#${iconName}`);
            svg.appendChild(use);
            indicator.appendChild(svg);
        }

        const label = document.createElement('span');
        label.textContent = `From: +${strategyInfo.protectFrom}`;
        indicator.appendChild(label);
    }

    return indicator;
}

/**
 * Get game object via React fiber tree traversal
 * @returns {Object|null} Game component instance
 */
function getGameObject() {
    const rootEl = document.getElementById('root');
    const rootFiber = rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current;
    if (!rootFiber) return null;

    function find(fiber) {
        if (!fiber) return null;
        if (fiber.stateNode?.handleGoToAction) return fiber.stateNode;
        return find(fiber.child) || find(fiber.sibling);
    }

    return find(rootFiber);
}

/**
 * Create a "Return to Action" tab for navigating back after buying materials
 * @param {HTMLElement} referenceTab - Tab element to clone structure from
 * @returns {HTMLElement|null} Return tab element, or null if no stored context
 */
function createReturnTab(referenceTab) {
    let displayName;
    const baseStep = nextBaseStep();

    if (baseStep) {
        displayName = baseStep.label;
    } else if (storedUpgradeBaseAcquisition?.kind.endsWith('-enhance')) {
        const acquisition = storedUpgradeBaseAcquisition;
        displayName = `Enhance +${acquisition.startLevel} → +${acquisition.targetLevel} before crafting`;
    } else if (storedActionHrid) {
        const details = dataManager.getActionDetails(storedActionHrid);
        displayName = details?.name || storedActionHrid.split('/').pop();
        if (storedNumActions > 0) displayName += ` (\u00d7${formatWithSeparator(storedNumActions)})`;
    } else if (storedEnhancementContext) {
        const ctx = storedEnhancementContext;
        const itemName = dataManager.getItemDetails(ctx.itemHrid)?.name || '...';
        displayName = `${itemName} +${ctx.startLevel}\u2192+${ctx.targetLevel}`;
    } else if (storedAlchemyContext) {
        const ctx = storedAlchemyContext;
        const itemName = dataManager.getItemDetails(ctx.itemHrid)?.name || '...';
        displayName = `${itemName} (\u00d7${formatWithSeparator(ctx.numActions)})`;
    } else {
        return null;
    }

    const tab = referenceTab.cloneNode(true);
    tab.setAttribute('data-mwi-custom-tab', 'true');
    tab.setAttribute('data-mwi-tab-owner', TAB_OWNER);
    tab.classList.remove('Mui-selected');
    tab.setAttribute('aria-selected', 'false');
    tab.setAttribute('tabindex', '-1');

    const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
    if (badgeSpan) {
        badgeSpan.innerHTML = `
            <div style="text-align: center;">
                <div>\u21a9 Return</div>
                <div data-mwi-return-label style="font-size: 0.75em; color: #60a5fa;">${displayName}</div>
            </div>
        `;
    }

    tab.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleReturnToAction();
    });

    return tab;
}

/**
 * Where Return goes for a base that is crafted, then enhanced, then used: the first of those not done yet.
 * @param {Array<Object>} [materials] - The bill's lines, when just counted
 * @returns {{label: string, actionHrid: string, actions: number, enhance: Object|null}|null} Null for any other bill
 */
function nextBaseStep(materials) {
    const acquisition = storedUpgradeBaseAcquisition;
    if (!acquisition?.baseCrafts || !acquisition.kind.endsWith('-enhance') || !storedActionHrid) return null;
    const line = craftedBaseLine(materials || productionBillLines());
    if (!line) return null;
    const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
    const craft = (actionHrid, itemHrid, units) => {
        const details = dataManager.getActionDetails(actionHrid);
        const actions = Math.ceil(units / (details?.outputItems?.[0]?.count || 1));
        const name = itemHrid ? nameOf(itemHrid) : details?.name || actionHrid.split('/').pop();
        return { label: `${name} (\u00d7${formatWithSeparator(actions)})`, actionHrid, actions, enhance: null };
    };
    const [step] = line.craftSteps || [];
    if (step) return craft(plannedCraftsOf(acquisition)[step.itemHrid], step.itemHrid, step.count);
    const startLevel = line.heldLevel || 0;
    if (startLevel >= acquisition.targetLevel) return craft(storedActionHrid, null, storedNumActions);
    return {
        label: `Enhance +${startLevel} \u2192 +${acquisition.targetLevel} before crafting`,
        actionHrid: ENHANCE_ACTION_HRID,
        actions: 0,
        enhance: { itemHrid: acquisition.itemHrid, startLevel },
    };
}

/**
 * Open the Enhancing panel with the stack being enhanced preselected.
 *
 * Enhancing is the single action `/actions/enhancing/enhance`, so it is reached
 * through `handleGoToAction` like any other (there is no `handleChangeNavTarget`
 * on the game component). When the inventory still holds a stack at the starting
 * level, the game's own `handleEnhanceItem` preselects it; otherwise the panel
 * opens with nothing selected.
 *
 * @param {Object} game - Game component instance
 * @param {{itemHrid: string, startLevel: number}} ctx - Stored enhancement context
 */
function openEnhancingPanel(game, ctx) {
    const inventory = dataManager.getInventory?.() || [];
    const stack = inventory.find(
        (item) =>
            item &&
            item.itemHrid === ctx.itemHrid &&
            (item.itemLocationHrid || ENHANCE_INVENTORY_LOCATION) === ENHANCE_INVENTORY_LOCATION &&
            (Number(item.enhancementLevel) || 0) === (Number(ctx.startLevel) || 0) &&
            (item.count == null || item.count > 0)
    );
    const hash = stack
        ? stack.hash ||
          buildItemHash(
              dataManager.getCurrentCharacterId?.(),
              ENHANCE_INVENTORY_LOCATION,
              ctx.itemHrid,
              Number(ctx.startLevel) || 0
          )
        : null;

    if (hash && typeof game.handleEnhanceItem === 'function') {
        game.handleEnhanceItem(hash);
    } else if (typeof game.handleGoToAction === 'function') {
        game.handleGoToAction(ENHANCE_ACTION_HRID);
    }
}

/**
 * Navigate back to the stored action and restore input values
 */
async function handleReturnToAction() {
    const game = getGameObject();
    if (!game) return;

    // Captured before navigating: leaving the marketplace runs the cleanup that
    // clears the stored context, and the count is restored after that
    const alchemyContext = storedAlchemyContext;
    const baseStep = nextBaseStep();
    const restoreCount = baseStep
        ? baseStep.actions
        : storedUpgradeBaseAcquisition?.kind.endsWith('-enhance')
          ? 0
          : storedActionHrid
            ? storedNumActions
            : alchemyContext
              ? alchemyContext.numActions
              : 0;
    const inputSelector = alchemyContext
        ? `${ALCHEMY_PANEL_SELECTOR} [class*="maxActionCountInput"] input`
        : '[class*="maxActionCountInput"] input';

    if (baseStep?.enhance) {
        openEnhancingPanel(game, baseStep.enhance);
    } else if (baseStep) {
        game.handleGoToAction(baseStep.actionHrid);
    } else if (storedUpgradeBaseAcquisition?.kind.endsWith('-enhance')) {
        openEnhancingPanel(game, storedUpgradeBaseAcquisition);
    } else if (storedActionHrid) {
        game.handleGoToAction(storedActionHrid);
    } else if (storedEnhancementContext) {
        openEnhancingPanel(game, storedEnhancementContext);
    } else if (alchemyContext) {
        if (!openAlchemyPanel(game, alchemyContext)) return;
    } else {
        return;
    }

    // The game's alchemize call selects the item but not the tab, so a Transmute
    // bill would come back on whatever tab the game shows. Select it first: the
    // switch can reset the Repeat input restored below.
    if (alchemyContext?.actionType) await selectAlchemyTab(alchemyContext.actionType);

    // Restore the Repeat count - poll for the input to appear
    if (restoreCount > 0) {
        const maxAttempts = 20;
        for (let i = 0; i < maxAttempts; i++) {
            await new Promise((resolve) => {
                timerRegistry.scheduleTimeout(resolve, 100);
            });

            const input =
                document.querySelector(inputSelector) ||
                (alchemyContext
                    ? null
                    : document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input[type="number"]'));
            if (input) {
                setReactInputValue(input, restoreCount);
                break;
            }
        }
    }
}

/**
 * Select the stored alchemy tab by position once the panel's strip has mounted
 * (see `selectAlchemyTab` in utils/alchemy-navigation.js).
 *
 * @param {string} actionType - The stored tab, e.g. 'transmute'
 * @returns {Promise<void>}
 */
export function selectAlchemyTab(actionType) {
    return selectAlchemyTabAt(actionType, timerRegistry.scheduleTimeout);
}

/**
 * Open the Alchemy panel on the item the bill was for (see `openAlchemyOnItem`).
 *
 * @param {Object} game - Game component instance
 * @param {{itemHrid: string, actionType: string|null}} ctx - Stored alchemy context
 * @returns {boolean} Whether a navigation was made
 */
function openAlchemyPanel(game, ctx) {
    return openAlchemyOnItem(game, ctx);
}

/**
 * Create custom tabs for missing materials
 * @param {Array} missingMaterials - Array of missing material objects
 * @param {Object|null} strategyInfo - Auto-calculated protection strategy info
 */
function createMissingMaterialTabs(missingMaterials, strategyInfo = null) {
    const tabsContainer = visibleTabsContainer();

    if (!tabsContainer) {
        console.error('[MissingMats] Tabs container not found');
        return false;
    }

    // Remove any existing custom tabs first (preserve stored context — we're recreating, not leaving)
    removeMaterialTabs({ owner: TAB_OWNER });
    currentMaterialsTabs.length = 0;

    // Get reference tab for cloning (use "My Listings" as template)
    const referenceTab = Array.from(tabsContainer.children).find((btn) => btn.textContent.includes('My Listings'));

    if (!referenceTab) {
        console.error('[MissingMats] Reference tab not found');
        return false;
    }

    // Enable flex wrapping for multiple rows (like game's native tabs)
    if (tabsContainer) {
        tabsContainer.style.flexWrap = 'wrap';
    }

    // See attachRegularTabClearListener: clears the armed quantity when a
    // *different* native tab is picked, but not on "+ New Buy Listing" /
    // "+ New Sell Listing" — those live in the same flex row but aren't MUI
    // Tabs.
    attachRegularTabClearListener(tabsContainer, () => autofillManager.clearQuantity());

    // Create tab for each missing material
    currentMaterialsTabs.length = 0; // Clear without reassigning (preserves observer reference)

    // Add strategy indicator if auto-calculated
    if (strategyInfo) {
        const indicator = createStrategyIndicator(strategyInfo);
        insertTabInOrder(tabsContainer, indicator, 'material');
        currentMaterialsTabs.push(indicator);
    }

    // One tab per item and level: a charm's input row and upgrade row are one purchase
    for (const material of mergeMaterialsByItem(missingMaterials)) {
        if (material.ownedInput || material.crafted || material.acquisition?.kind.startsWith('owned')) continue;
        const tab = buildMarketplaceMaterialTab(material, referenceTab);
        insertTabInOrder(tabsContainer, tab, 'material');
        currentMaterialsTabs.push(tab);
    }

    // Add "Return to Action" tab at the end
    const preparation = createBasePreparationIndicator(missingMaterials);
    if (preparation) {
        insertTabInOrder(tabsContainer, preparation, 'material');
        currentMaterialsTabs.push(preparation);
    }
    const returnTab = createReturnTab(referenceTab);
    if (returnTab) {
        insertTabInOrder(tabsContainer, returnTab, 'return');
        currentMaterialsTabs.push(returnTab);
    }

    const generation = billGeneration;
    const next = createNextMaterialControl({
        referenceTab,
        getTabs: () => currentMaterialsTabs,
        owner: TAB_OWNER,
        isCurrent: () => generation === billGeneration,
        arm: armLine,
        disarm: (quantity) => autofillManager.clearPending(quantity),
        ordersFor: lineOrders,
        lineTermsFor: lineTerms,
    });
    insertTabInOrder(tabsContainer, next, 'next');
    currentMaterialsTabs.push(next);

    // One click, every pinned tab (material tabs, the strategy indicator, and
    // Return) gone, landing back on the plain Market Listings view
    const clearAllControl = createClearAllTabsControl(referenceTab, () => handleClearAllClick(true), {
        owner: TAB_OWNER,
    });
    insertTabInOrder(tabsContainer, clearAllControl, 'close-all');
    currentMaterialsTabs.push(clearAllControl);
    return true;
}
/**
 * Setup inventory listener for live tab updates
 * Listens for inventory changes via websocket and updates tabs accordingly
 */
function setupInventoryListener() {
    ensureCleanupObserver();

    // Remove existing listener if any
    if (inventoryUpdateHandler) {
        webSocketHook.off('*', inventoryUpdateHandler);
    }

    // A buy order placed, filled or cancelled moves the badges. Heard from the data manager as well as the
    // socket below, since its copy of the listings is current by then
    if (billListingsHandler) dataManager.off('market_listings_updated', billListingsHandler);
    billListingsHandler = () => updateTabsOnInventoryChange();
    dataManager.on('market_listings_updated', billListingsHandler);
    // Kept with the bill, not the feature: a bill can be opened with the button's own setting off
    billOrdersSettingOff?.();
    billOrdersSettingOff = config.onSettingChange?.(COUNT_ORDERS_SETTING, () => updateTabsOnInventoryChange());

    // Create new listener that watches for inventory-related messages
    inventoryUpdateHandler = (data) => {
        // Check if this message might affect inventory
        // Common message types that update inventory:
        // - item_added, item_removed, items_updated
        // - market_buy_complete, market_sell_complete
        // - action_completed carries inventory deltas in endCharacterItems
        // - Or any message with inventory field
        if (
            data.type?.includes('item') ||
            data.type?.includes('inventory') ||
            data.type?.includes('market') ||
            data.inventory ||
            data.characterItems ||
            data.endCharacterItems?.length
        ) {
            updateTabsOnInventoryChange();
        }
    };

    webSocketHook.on('*', inventoryUpdateHandler);
    unsubscribeBaseReservations?.();
    unsubscribeBaseReservations = null;
    if (baseQueueHandler) {
        dataManager.off('actions_updated', baseQueueHandler);
        dataManager.off('items_updated', baseQueueHandler);
    }
    baseQueueHandler = null;
    if (billCharacterHandler) dataManager.off('character_switching', billCharacterHandler);
    // Every shopping bill belongs to the current character, including plain
    // lists opened without this feature's initialize() lifecycle.
    billCharacterHandler = handleMarketplaceCleanup;
    dataManager.on('character_switching', billCharacterHandler);
    if (storedUpgradeBaseAcquisition || storedClaimedBy || storedMaterialList?.ownedInputs?.length) {
        // Checking ownership writes nothing. Calling the full tab update here
        // would reserve again and recursively trigger this same notification.
        const validateBase = () => {
            // The card claimed after the tabs did; a release with nothing held is not a change
            if (cardHoldsBill()) release(RESERVATION_OWNER);
            if (storedMaterialList?.ownedInputs?.length) {
                if (listMaterials(storedMaterialList).some((line) => line.acquisitionUnavailable))
                    handleMarketplaceCleanup();
                return;
            }
            if (!storedActionHrid) return;
            const lines = productionBillLines();
            if (lines.some((line) => line.acquisitionUnavailable)) handleMarketplaceCleanup();
        };
        unsubscribeBaseReservations = onReservationsChanged(validateBase);
        baseQueueHandler = validateBase;
        dataManager.on('actions_updated', baseQueueHandler);
        // A completed action reports what it used up only as an inventory update, not a queue
        // change: an infinite or ignored-queue craft can spend the owned source while the bill is open
        dataManager.on('items_updated', baseQueueHandler);
        validateBase();
    } else if (storedMaterialList?.recount) {
        // The queue moves such a list as well as the bag does
        baseQueueHandler = () => updateTabsOnInventoryChange();
        dataManager.on('actions_updated', baseQueueHandler);
    }
}

/**
 * Recount the open craft's bill.
 * @returns {Array<Object>} Its lines
 */
function productionBillLines() {
    return calculateMaterialRequirements(
        storedActionHrid,
        storedNumActions,
        !config.getSetting('actions_missingMaterialsButton_ignoreQueue'),
        {
            ownerId: billOwners(),
            upgradeItemLevel: storedUpgradeItemLevel,
            upgradeBaseAcquisition: storedUpgradeBaseAcquisition,
            loadoutId: storedLoadoutId,
        }
    );
}

/**
 * Update all custom tabs when inventory changes
 * Recalculates materials and updates badge display
 * @param {{claim?: boolean}} [options] - Skip restating a bill just claimed by its opener
 */
function updateTabsOnInventoryChange({ claim = true } = {}) {
    // Check if tabs still exist
    if (currentMaterialsTabs.length === 0) {
        return;
    }

    let updatedMaterials;

    if (storedEnhancementContext) {
        // Enhancement mode
        const ctx = storedEnhancementContext;
        updatedMaterials = planRequirementLines(ctx.plan || null, {
            itemHrid: ctx.itemHrid,
            startLevel: ctx.startLevel,
            targetLevel: ctx.targetLevel,
            protectionItemHrid: ctx.protectionItemHrid,
            protectFrom: ctx.protectFromLevel,
            repeatCount: ctx.repeatCount,
            ownerId: RESERVATION_OWNER,
            copies: ctx.copies,
        });
    } else if (storedActionHrid && storedNumActions > 0) {
        // Production mode
        updatedMaterials = productionBillLines();
    } else if (storedAlchemyContext) {
        updatedMaterials = alchemyMaterials(storedAlchemyContext);
    } else if (storedMaterialList) {
        updatedMaterials = listMaterials(storedMaterialList);
        // A craft bill whose recount reaches a stack it opened without (a key craft its order covered, since
        // cancelled) gets that stack's tab now, and the claim below covers it
        const { craftBill, recount } = storedMaterialList;
        if ((craftBill || recount) && adoptNewBillLines(storedMaterialList)) {
            updatedMaterials = listMaterials(storedMaterialList);
        }
    } else {
        return;
    }

    if (updatedMaterials.some((line) => line.acquisitionUnavailable)) {
        // The assumed copy was spent, listed or reserved elsewhere. Close this
        // stale shopping plan rather than offer a replacement it never priced.
        handleMarketplaceCleanup();
        return;
    }

    // The bill has been recomputed; the claim behind it moves with it — but a
    // bill opened under a caller's own owner id is that caller's claim, made
    // once when it opened the tabs. Restating it here under the tabs' own owner
    // would put a second claim on one shopping trip, and since the tabs net
    // against every owner but the caller's, the trip would then be short
    // against itself.
    if (claim && !storedMaterialList?.ownerId) claimOpenBill(updatedMaterials);

    // One row per item and level, as on the tabs: find() would otherwise return a charm's input row for
    // both of its rows. A crafted row has no tab, and copies of it bought for another use must not read it
    const tabMaterials = mergeMaterialsByItem(updatedMaterials).filter((line) => !line.crafted);

    // Update each existing tab
    currentMaterialsTabs.forEach((tab) => {
        const itemHrid = tab.getAttribute('data-item-hrid');
        const level = Number(tab.getAttribute('data-enhancement-level')) || 0;
        const material = tabMaterials.find((m) => m.itemHrid === itemHrid && (m.enhancementLevel || 0) === level);

        if (material) {
            updateTabBadge(tab, billTabMaterial(material));
        } else if (tab.dataset.basePreparation && plannedCraftsOf(storedUpgradeBaseAcquisition)) {
            // What is left to craft moves with the bag too
            tab.textContent = basePreparationText(storedUpgradeBaseAcquisition, updatedMaterials);
            tab.title = craftFirstText(updatedMaterials);
        }
        const returnLabel = tab.querySelector?.('[data-mwi-return-label]');
        const baseStep = returnLabel && nextBaseStep(updatedMaterials);
        if (baseStep) returnLabel.textContent = baseStep.label;
    });
    // Controls pinned beside the tabs (Buy next) re-read the badges
    currentMaterialsTabs.forEach((tab) => {
        if (tab.hasAttribute('data-mwi-buy-next') || tab.hasAttribute(NEXT_ATTR)) {
            tab.dispatchEvent(new Event('mwi-tabs-updated'));
        }
    });
}

/**
 * Handle the "× All" control: the same teardown as leaving the marketplace
 * (every pinned tab and the Return tab gone, the armed quantity cleared, the
 * inventory listener dropped), triggered by the player instead of by navigation.
 * @param {boolean} returnToMarketListings - Click the native Market Listings tab
 *   afterward, so the strip that just lost its selected custom tab does not sit
 *   on nothing. Skipped for the Tester shop hand-off, which has no such tab —
 *   the Tester tab itself is already the "normal" view there.
 */
function handleClearAllClick(returnToMarketListings) {
    handleMarketplaceCleanup();
    if (returnToMarketListings) {
        navigateToMarketListingsTab();
    }
}

/**
 * Handle marketplace cleanup (when leaving marketplace)
 * Called by the marketplace cleanup observer
 */
function handleMarketplaceCleanup() {
    removeMaterialTabs({ owner: TAB_OWNER });
    currentMaterialsTabs.length = 0; // Clear without reassigning (preserves observer reference)

    // Clean up inventory listener
    if (inventoryUpdateHandler) {
        webSocketHook.off('*', inventoryUpdateHandler);
        inventoryUpdateHandler = null;
    }

    unsubscribeBaseReservations?.();
    unsubscribeBaseReservations = null;
    if (baseQueueHandler) {
        dataManager.off('actions_updated', baseQueueHandler);
        dataManager.off('items_updated', baseQueueHandler);
    }
    baseQueueHandler = null;
    if (billListingsHandler) dataManager.off('market_listings_updated', billListingsHandler);
    billListingsHandler = null;
    billOrdersSettingOff?.();
    billOrdersSettingOff = null;
    if (billCharacterHandler) dataManager.off('character_switching', billCharacterHandler);
    billCharacterHandler = null;

    // The tabs are the panel: leaving the marketplace closes it, and a
    // transient claim does not outlive what made it
    release(RESERVATION_OWNER);

    // Clear stored context — only when genuinely leaving the marketplace
    billGeneration++;
    storedUpgradeBaseAcquisition = null;
    storedClaimedBy = null;
    storedActionHrid = null;
    storedNumActions = 0;
    storedEnhancementContext = null;
    storedMaterialList = null;
    storedAlchemyContext = null;
    autofillManager.clearQuantity();
    announceBillClosed();
}

/**
 * A bill of materials against the inventory, in the shape the tabs draw.
 *
 * Only unenhanced copies count as "have", as in the action calculator — an
 * enhanced piece is not what a house level or a recipe consumes. Nothing is
 * reserved for the action queue here: a house level is not an action.
 *
 * A line may name an enhancement level, which is how the simulators' Upgrade
 * tab asks for a piece of gear rather than a material: the tab then opens that
 * level's listing, and only copies already at that level count as held. The
 * field is carried only where it means something, so a plain bill's line is
 * the object it has always been. `unclaimedBoughtCount` is +0-only, so a
 * levelled line does not consult it — a buy order for the unenhanced item is
 * not progress towards a +7.
 *
 * A line may also carry `queued`: units the finite action queue will already
 * consume, which are not this bill's to spend either (the Alchemy panel's bill
 * passes it; every other caller leaves it out and gets 0, as before), and
 * `queuedBy`, those units by queued action: the ones a plan's own queued step
 * will use are in that plan's claim too and are deducted once.
 *
 * @param {Array<{itemHrid: string, count: number, enhancementLevel?: number, queued?: number}>} lines - What
 *   is needed, in total
 * @param {string|null} [ownerId] - Who is asking, for the reservation ledger. The asking
 *   owner's own claim is never deducted, and nothing is deducted while the ledger is off
 *   or when no owner is named — omitting it is how every caller that predates the ledger
 *   calls this, and it must go on meaning "the ledger is not part of these figures"
 * @param {Map<string, number>} [ownedInBag] - Bag units required as separate owned inputs,
 *   keyed by item hrid with `@level` for enhanced copies. They cannot also satisfy a purchase line.
 * @param {string|null} [forAction] - The action the bill is for, see `reservationDetail`
 * @param {string|null} [enhancing] - The item the bill enhances, see `reservationDetail`
 * @returns {Array<Object>} Material objects for `createMaterialTab`
 */
export function materialsFromList(lines, ownerId = null, ownedInBag = new Map(), forAction = null, enhancing = null) {
    const inventory = dataManager.getInventory?.() || [];
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap || {};
    const out = [];
    for (const line of lines || []) {
        const baseRequired = Math.max(0, Math.floor(Number(line?.count) || 0));
        // `keepZero`: a craft bill's line whose crafts have fallen to none still reports, so its tab does not
        // keep showing the old figure
        if (!line?.itemHrid || (baseRequired <= 0 && !line.keepZero)) continue;
        const details = itemDetailMap[line.itemHrid];
        const level = Math.max(0, Math.floor(Number(line.enhancementLevel) || 0));
        // A line opened with an `orderCredit` was netted by buy orders that were then resting: the units
        // those orders deliver are held stock but were never purchases (`openFilled`), and an order that
        // ended undelivered is a shortfall again (`addBack`). Both are 0 for every other line
        const { openFilled, addBack } = lineCredit(line, level);
        const required = baseRequired + addBack;
        // Bought-but-unclaimed units on the player's own buy orders count as
        // held — it is what makes the Missing figure fall while the order
        // fills instead of only after a trip to My Listings
        //
        // Only a copy actually sitting in the bag counts as stock, matching
        // `heldInInventory` — `getInventory()` mixes inventory, equipped and
        // listed copies into one array, and a recipe cannot spend an equipped
        // piece or one on the auction. A row with no location at all (a test
        // fixture, or a source that never carried the field) is kept, so this
        // stays the same for every caller that predates location mattering.
        const have = Math.max(
            0,
            (level > 0 ? 0 : unclaimedBoughtCount(line.itemHrid)) +
                inventory
                    .filter(
                        (i) =>
                            i.itemHrid === line.itemHrid &&
                            (i.enhancementLevel || 0) === level &&
                            (!i.itemLocationHrid || i.itemLocationHrid === INVENTORY_LOCATION)
                    )
                    .reduce((sum, i) => sum + (i.count || 0), 0) -
                openFilled
        );
        const queued = Math.max(0, Math.floor(Number(line.queued) || 0));
        const asker = {
            excludeOwner: ownerId,
            forAction,
            ...(enhancing ? { enhancing } : {}),
            ...(queued > 0 && line.queuedBy ? { queuedBy: line.queuedBy } : {}),
        };
        const key = level > 0 ? `${line.itemHrid}@${level}` : line.itemHrid;
        const owned = ownedInBag.get(key) || 0;
        // The separate owned inputs get their physical bag copies first. A
        // purchase line can use only the remainder, even though both roles
        // are excluded together as this bill's own reservation in the ledger.
        // Stock another plan has claimed or the queue will eat is unavailable too.
        const unclaimed = ownerId ? effectiveInventory(line.itemHrid, level, { ...asker, held: have }) : have;
        const available = Math.max(0, unclaimed - queued - owned);
        const missing = Math.max(0, required - available);
        const reserved = ownerId ? reservedElsewhere(line.itemHrid, level, asker) : 0;
        // Only when a claim is what put the line short: an empty bag needs no explanation
        const reservedNote =
            missing > 0 && have - queued - owned >= required ? shortfallNote(missing, line.itemHrid, level, asker) : '';
        out.push({
            itemHrid: line.itemHrid,
            itemName: details?.name || line.itemHrid.split('/').pop().replace(/_/g, ' '),
            ...(level > 0 ? { enhancementLevel: level } : {}),
            required,
            have,
            // Units a still-open credited order has delivered since the open: held, this bill's, but already
            // taken off `have` (and so never in `required`). The claim must cover them too. Only when there
            // are some, so every other line keeps its shape.
            ...(openFilled > 0 ? { openFilled } : {}),
            queued,
            available,
            missing,
            isTradeable: details?.isTradable === true,
            isUpgradeItem: false,
            ...(reserved > 0 ? { reserved } : {}),
            ...(reservedNote ? { reservedNote } : {}),
        });
    }
    return out;
}

/**
 * Lines whose `queued` units, taken when the bill opened, are let go as the queue spends them: a craft that has
 * run has already taken its materials out of the bag, so still setting them aside would bill them twice. Never more
 * than at the open, so the bill's own crafts, once queued, are not deducted on top of the bill.
 * @param {Array<Object>} lines - Lines for `materialsFromList`
 * @returns {Array<Object>} The same lines, each `queued` at most what the queue still has to spend
 */
function withQueueSpent(lines) {
    if (!lines.some((line) => Number(line.queued) > 0)) return lines;
    const live = config.getSetting('actions_missingMaterialsButton_ignoreQueue')
        ? new Map()
        : calculateQueuedMaterialsForAction(null);
    return lines.map((line) => {
        if (!(Number(line.queued) > 0)) return line;
        const key = line.enhancementLevel > 0 ? `${line.itemHrid}@${line.enhancementLevel}` : line.itemHrid;
        const spent = { ...line, queued: Math.min(line.queued, live.get(key) || 0) };
        if (line.queuedBy) {
            const left = live.byAction?.(key) || {};
            spent.queuedBy = Object.fromEntries(
                Object.entries(line.queuedBy).map(([hrid, units]) => [hrid, Math.min(units, left[hrid] || 0)])
            );
        }
        return spent;
    });
}

/**
 * Recount a list's owned prerequisites separately from its purchasable lines.
 * Exact location prevents a missing bag copy from becoming the distinct worn
 * piece already credited as sold. The ledger itself remains item/level scoped.
 * Nothing bought-but-unclaimed can replace an explicitly owned physical copy.
 * @param {Object} context - The transient list and owned source descriptors
 * @returns {Array<Object>} Full requirements, including non-purchasable owned inputs
 */
function listMaterials(context) {
    const ownerId = context.ownerId || RESERVATION_OWNER;
    // The goals this bill is shopping for: their claims are this bill's own materials
    const goalOwners = (context.rooms || []).flatMap((room) => goalPlanner()?.houseClaimOwners?.(room) || []);
    const sameBill = [...goalOwners, ...(context.claimedBy || [])];
    const notAgainst = sameBill.length ? [ownerId, ...sameBill] : ownerId;
    const { enhancing } = context;
    const ownedMaterials = [];
    const ownedInBag = new Map();
    const inventory = dataManager.getInventory?.() || [];
    const queued =
        !context.ownedInputs?.length || config.getSetting('actions_missingMaterialsButton_ignoreQueue')
            ? new Map()
            : calculateQueuedMaterialsForAction(null);
    const claimed = new Map();
    for (const input of context.ownedInputs || []) {
        const level = Math.max(0, Math.floor(Number(input.enhancementLevel) || 0));
        const required = Math.max(0, Math.floor(Number(input.count) || 0));
        const key = level > 0 ? `${input.itemHrid}@${level}` : input.itemHrid;
        const have =
            input.sourceLocation && input.sourceLocation !== '/item_locations/market_listing'
                ? inventory
                      .filter(
                          (item) =>
                              item.itemHrid === input.itemHrid &&
                              (item.enhancementLevel || 0) === level &&
                              (item.itemLocationHrid || INVENTORY_LOCATION) === input.sourceLocation &&
                              item.count !== 0
                      )
                      .reduce((total, item) => total + (item.count ?? 1), 0)
                : 0;
        // Reservations and queued crafts do not identify a source location.
        // Deduct them conservatively, once per stack, just as owned craft bases do.
        const used = claimed.get(key) || 0;
        const hold = queuedFields(queued, key);
        const available = Math.max(
            0,
            effectiveInventory(input.itemHrid, level, {
                excludeOwner: notAgainst,
                ...(enhancing ? { enhancing } : {}),
                forAction: context.forAction,
                held: have,
                ...(hold.queuedBy ? { queuedBy: hold.queuedBy } : {}),
            }) -
                hold.queued -
                used
        );
        claimed.set(key, used + required);
        if (input.sourceLocation === INVENTORY_LOCATION) {
            ownedInBag.set(key, (ownedInBag.get(key) || 0) + required);
        }
        const missing = Math.max(0, required - available);
        ownedMaterials.push({
            itemHrid: input.itemHrid,
            enhancementLevel: level,
            required,
            missing,
            ownedInput: true,
            acquisitionUnavailable:
                context.characterId !== dataManager.getCurrentCharacterId?.() ||
                !input.itemHrid ||
                !required ||
                missing > 0,
        });
    }
    const lines = withQueueSpent(context.craftBill || context.recount ? linesNow(context) : context.lines);
    return [...materialsFromList(lines, notAgainst, ownedInBag, context.forAction, enhancing), ...ownedMaterials];
}

/**
 * Copies of an item at one level sitting in the bag, by the rule `materialsFromList` counts stock by.
 * @param {string} itemHrid - The item
 * @param {number} [level] - Enhancement level
 * @returns {number} Units held
 */
function bagCount(itemHrid, level = 0) {
    return (dataManager.getInventory?.() || [])
        .filter(
            (i) =>
                i.itemHrid === itemHrid &&
                (i.enhancementLevel || 0) === level &&
                (!i.itemLocationHrid || i.itemLocationHrid === INVENTORY_LOCATION)
        )
        .reduce((sum, i) => sum + (i.count || 0), 0);
}

/**
 * How many actions a craft needs now. A craft that makes a key the player is short of is re-derived from
 * the key's live stock, the way every other bill line is, so a cancelled key order brings its materials
 * back: the keys still to make are `requiredKeys` (held and uncollected at the open, plus what was short),
 * with ended orders' remainders added back and the open orders' own fills taken off the stock (they are
 * held but were never bought). Any other craft is the fixed count it was opened with.
 * @param {Object} craft - A craft of the open bill
 * @returns {number} Actions to craft
 */
function craftActionsNow(craft) {
    if (!craft.keyHrid) return Math.max(0, Math.floor(Number(craft.numActions) || 0));
    const owned = bagCount(craft.keyHrid) + unclaimedBoughtCount(craft.keyHrid);
    // With the setting off the key orders netted at the open are not counted. A key has no tab, so no line switch
    if (!countOrdersSetting()) {
        return Math.ceil(Math.max(0, craft.requiredKeys + (craft.creditCap || 0) - owned) / craft.perCraft);
    }
    const { openFilled, addBack } = orderCreditState(craft.orderCredit);
    const have = Math.max(0, owned - openFilled);
    // Orders bigger than the target (more on order than the count was netted by) keep covering it after part of
    // them ends: their surplus comes off before anything is brought back, so cancelling a 5-key order while 95 more
    // are on their way for a 10-key need brings back nothing, and an order bigger than the need never brings back
    // more than the need
    const ordered = (craft.orderCredit?.orders || []).reduce((sum, order) => sum + (Number(order.r0) || 0), 0);
    const surplus = Number.isFinite(craft.creditCap) ? Math.max(0, ordered - craft.creditCap) : 0;
    const short = Math.max(0, craft.requiredKeys + addBack - have - surplus);
    return Math.ceil(short / craft.perCraft);
}

/**
 * The lines of a craft bill: each craft's material requirement summed per stack, plus the `direct` items.
 * @param {{crafts: Array<Object>, direct: Array<Object>, queued: Object, queuedBy?: Object}} bill - The craft
 *   bill's descriptors
 * @returns {Array<Object>} Lines for `materialsFromList`
 */
function craftBillLines(bill) {
    const totals = new Map();
    for (const craft of bill.crafts || []) {
        const numActions = craftActionsNow(craft);
        if (!craft?.actionHrid || numActions <= 0) continue;
        for (const line of calculateMaterialRequirements(craft.actionHrid, numActions, false)) {
            // A line that names an enhancement level is a different stack
            const level = Math.max(0, Math.floor(Number(line.enhancementLevel) || 0));
            const key = `${line.itemHrid}@${level}`;
            const total = totals.get(key) || { itemHrid: line.itemHrid, enhancementLevel: level, count: 0 };
            total.count += line.required;
            totals.set(key, total);
        }
    }
    for (const item of bill.direct || []) {
        const count = Math.max(0, Math.floor(Number(item?.count) || 0));
        if (!item?.itemHrid || !count) continue;
        const level = Math.max(0, Math.floor(Number(item.enhancementLevel) || 0));
        const key = `${item.itemHrid}@${level}`;
        const total = totals.get(key) || { itemHrid: item.itemHrid, enhancementLevel: level, count: 0 };
        total.count += count;
        const onOrder = Math.max(0, Math.floor(Number(item?.onOrder) || 0));
        if (onOrder > 0) total.onOrder = (total.onOrder || 0) + onOrder;
        totals.set(key, total);
    }
    // What the finite action queue had already committed at the open, deducted once per aggregated line
    // unless "Ignore queued actions" is on: 10 lumber held for queued crafts is not free for the keys.
    // The queue map keys a +0 input by hrid and an enhanced one by `hrid@level`.
    return [...totals.values()].map((line) => {
        const queueKey = line.enhancementLevel > 0 ? `${line.itemHrid}@${line.enhancementLevel}` : line.itemHrid;
        const queued = bill.queued?.[queueKey] || 0;
        return {
            itemHrid: line.itemHrid,
            count: line.count,
            ...(line.enhancementLevel > 0 ? { enhancementLevel: line.enhancementLevel } : {}),
            ...(queued > 0 ? { queued } : {}),
            ...(queued > 0 && bill.queuedBy?.[queueKey] ? { queuedBy: bill.queuedBy[queueKey] } : {}),
            ...(line.onOrder > 0 ? { onOrder: line.onOrder } : {}),
        };
    });
}

/**
 * What a craft bill, or the caller of a list that can be recounted, needs as of now.
 * @param {Object} context - The open bill's stored context
 * @returns {Array<Object>|null} Null when it cannot be told now
 */
function recountedLines(context) {
    if (context.craftBill) return craftBillLines(context.craftBill);
    try {
        return context.recount() || null;
    } catch (error) {
        console.error('[MissingMats] A list could not be recounted:', error);
        return null;
    }
}

/**
 * A recounted bill's lines as of now: the stacks the bill opened with (the only ones with tabs), recounted
 * from the crafts or by the caller, each keeping the order credit snapshotted at the open. One that cannot be
 * recounted now keeps the last count.
 * @param {Object} context - The open bill's stored context
 * @returns {Array<Object>} Lines for `materialsFromList`
 */
function linesNow(context) {
    const recounted = recountedLines(context);
    if (!recounted) return context.lines;
    const fresh = new Map(recounted.map((l) => [`${l.itemHrid}@${l.enhancementLevel || 0}`, l]));
    const lines = context.lines.map((open) => {
        const now = fresh.get(`${open.itemHrid}@${open.enhancementLevel || 0}`);
        // The caller's own count goes with the queue's hold of the same moment
        const hold = context.recount ? { queued: now?.queued || 0, queuedBy: now?.queuedBy } : {};
        return { ...open, ...hold, count: now?.count || 0, keepZero: true };
    });
    if (context.recount) context.lines = lines;
    return lines;
}

/**
 * Add a tab for every stack a recount now needs that it opened without: a key craft its buy
 * order covered at the open, whose order has since ended, needs materials the open bill never listed.
 * A stack is taken on only when it is short (so it has something to buy) and a strip is on screen to put
 * its tab in, so the claim `claimOpenBill` makes never covers stock that has no tab.
 * @param {Object} context - The open bill's stored context; its `lines` gain each stack taken on
 * @returns {boolean} Whether a tab was added
 */
function adoptNewBillLines(context) {
    const lineKey = (line) => `${line.itemHrid}@${line.enhancementLevel || 0}`;
    const known = new Set(context.lines.map(lineKey));
    const extras = (recountedLines(context) || []).filter((line) => line.count > 0 && !known.has(lineKey(line)));
    if (!extras.length) return false;

    const anchorTab = currentMaterialsTabs.find((tab) => tab.isConnected && tab.parentElement);
    const container = anchorTab?.parentElement;
    if (!container) return false;
    const tester = currentMaterialsTabs.some((tab) => tab.hasAttribute('data-tester-sold'));
    const referenceTab = tester
        ? findTesterTab()
        : Array.from(container.children).find((btn) => btn.textContent.includes('My Listings'));
    if (!referenceTab) return false;

    const trial = materialsFromList(
        withQueueSpent(extras).map((line) => ({ ...line, keepZero: true })),
        context.ownerId || RESERVATION_OWNER
    );
    let added = false;
    for (const material of trial) {
        if (!(material.missing > 0)) continue;
        const level = material.enhancementLevel || 0;
        const line = extras.find((l) => l.itemHrid === material.itemHrid && (l.enhancementLevel || 0) === level);
        if (!line) continue;
        context.lines.push(line);
        const tab = tester
            ? buildTesterMaterialTab(material, referenceTab)
            : buildMarketplaceMaterialTab(material, referenceTab);
        insertTabInOrder(container, tab, 'material');
        currentMaterialsTabs.push(tab);
        added = true;
    }
    return added;
}

/** A stale source must never silently turn into a purchase absent from the quote. */
function assertOwnedListAvailable(materials) {
    if (!materials.some((line) => line.acquisitionUnavailable)) return;
    const error = new Error('An owned input is no longer available. Refresh the Equipment Watch route.');
    error.code = 'OWNED_INPUT_UNAVAILABLE';
    throw error;
}

/**
 * Open the marketplace on a bill of materials that is not an action's — a
 * house level's materials, or the two pieces a cross-slot gear swap buys, from
 * the simulators' Upgrade tab — one tab per item, each arming the buy box with
 * what is still missing, kept live as the inventory changes. The same tabs the
 * action panel button builds, from a list instead of a recipe. A line that
 * names an enhancement level opens that level's listing.
 *
 * @param {Array<{itemHrid: string, count: number, enhancementLevel?: number, onOrder?: number, price?: number,
 *   maxPrice?: number, form?: 'order'|'instant'}>} lines - Totals needed. `price`, `maxPrice` and `form` make the
 *   line's tab open that buy form filled in, see bill-line-price.js. A line's `onOrder` is the resting buy-order units its `count` was already netted by (the total is
 *   what is wanted less those); they are credited by order, see order-credit.js
 * @param {Object} [options] - Options
 * @param {string|null} [options.ownerId] - The caller's reservation-ledger owner id, when it
 *   keeps a claim of its own; without one the open tabs claim the bill themselves
 * @param {string|null} [options.forAction] - The action the bill is for: another claim held for the same job (a
 *   walk crafting it) is not counted against the bill
 * @param {Array<Object>} [options.ownedInputs] - Required owned copies, each naming itemHrid,
 *   enhancementLevel, count and sourceLocation. They are claimed but never offered as purchases.
 * @param {string|null} [options.enhancing] - The item the bill is for enhancing or building: a goal's claim for
 *   enhancing it is not counted against the bill
 * @param {() => Array<Object>|null} [options.recount] - The lines as of now, for a caller whose need moves with the
 *   queue or its own plan: asked at every update, so what a queued craft delivers is not counted off twice. A stack
 *   newly short gets a tab; null keeps the last count
 * @param {Array<string>|null} [options.claimedBy] - As {@link openMissingMaterials}'s
 * @param {Array<string>} [options.rooms] - The house rooms the bill is for: their goals' claims are not either
 * @returns {Promise<boolean>} Whether the marketplace opened and the tabs were drawn
 */
export async function openMaterialsList(
    lines,
    {
        ownerId = null,
        forAction = null,
        ownedInputs = [],
        craftBill = null,
        enhancing = null,
        rooms = [],
        recount = null,
        claimedBy = null,
    } = {}
) {
    const wanted = (lines || []).filter((line) => line?.itemHrid && Number(line.count) > 0);
    if (!wanted.length) return false;
    const characterId = dataManager.getCurrentCharacterId?.();
    const context = structuredClone({
        lines: wanted,
        ownerId,
        forAction,
        ownedInputs,
        characterId,
        craftBill,
        enhancing,
        rooms,
        claimedBy,
    });
    context.recount = recount;
    // A line may carry `onOrder`, resting buy-order units its count was already netted by. Snapshot those
    // orders now, before anything awaits, so their own fills are not subtracted a second time as stock
    for (const line of context.lines) {
        if (!(Number(line.enhancementLevel) > 0) && Number(line.onOrder) > 0) {
            line.orderCredit = snapshotOrderCredit(line.itemHrid, line.onOrder);
        }
    }
    const materials = listMaterials(context);
    // A stale quote must leave the existing bill and its claim intact.
    assertOwnedListAvailable(materials);

    billGeneration++;
    storedUpgradeBaseAcquisition = null;
    storedActionHrid = null;
    storedNumActions = 0;
    storedEnhancementContext = null;
    storedUpgradeItemLevel = 0;
    storedAlchemyContext = null;
    storedMaterialList = context;
    storedClaimedBy = claimedBy;
    announceBillClosed();

    // A caller that keeps a claim of its own has already made it (the crafting
    // plan does, on the click that opened this); only an anonymous bill is
    // claimed here, under the tabs' own transient owner
    const isCurrent = () => storedMaterialList === context && dataManager.getCurrentCharacterId?.() === characterId;
    // Counted again: the new bill starts with no line switched off
    const opened = await openWhereBought(listMaterials(context));
    if (!isCurrent()) return false;
    if (!opened) {
        if (context.ownedInputs?.length) handleMarketplaceCleanup();
        return false;
    }
    const fresh = listMaterials(context);
    if (fresh.some((line) => line.acquisitionUnavailable)) {
        handleMarketplaceCleanup();
        assertOwnedListAvailable(fresh);
    }
    if (!ownerId) await claimOpenBill(fresh);
    else await release(RESERVATION_OWNER);
    if (!isCurrent()) return false;
    setupInventoryListener();
    // Navigation and the claim write both await: stock may have moved since the
    // tabs were drawn. Refresh the quantities before a click can arm a stale buy
    // amount. This also removes an old anonymous claim from an external owner's
    // figures after the release above, without claiming the same bill twice.
    if (isCurrent()) updateTabsOnInventoryChange({ claim: false });
    return isCurrent();
}

/**
 * Bring the open list of one owner up to date, after its own plan has changed.
 * @param {string} ownerId - The `ownerId` it was opened with
 */
export function recountMaterialsList(ownerId) {
    if (openBillOwner() === ownerId) updateTabsOnInventoryChange();
}

const billListeners = new Set();

/**
 * Hear of the open bill being closed or replaced, so that what was kept for it can be let go.
 * @param {() => void} listener - Called after `openBillOwner` may have changed
 * @returns {() => void} Unsubscribe
 */
export function onBillClosed(listener) {
    billListeners.add(listener);
    return () => billListeners.delete(listener);
}

/** Tell the listeners the bill that was open is gone */
function announceBillClosed() {
    for (const listener of [...billListeners]) {
        try {
            listener();
        } catch (error) {
            console.error('[MissingMats] A bill listener failed:', error);
        }
    }
}

/**
 * The reservation owner behind the bill of materials currently on screen, when
 * that bill was opened by a caller holding a claim of its own.
 *
 * The seam a caller needs to answer "is my shopping trip still open?". A
 * crafting plan's claim is supposed to live exactly as long as the player can
 * see the plan, and clicking Buy Missing Materials navigates away from the
 * action panel — so without this the claim behind the very trip the player is
 * on would be swept the moment the panel unmounted.
 *
 * Null once the tabs are gone (leaving the marketplace, the × All control) or
 * for a bill the tabs claimed themselves.
 *
 * @returns {string|null} The caller's owner id, or null
 */
export function openBillOwner() {
    if (!currentMaterialsTabs.length) return null;
    return storedMaterialList?.ownerId || null;
}

/**
 * Open the marketplace on the materials an action is short of.
 *
 * The same thing the button in the action panel does, reachable from anywhere.
 * Equipment Watch wants it for a craft it is saving towards, and that card is
 * in another bundle — so this is the seam rather than a second implementation
 * of the tab-building, which is where the two would drift apart.
 *
 * @param {string} actionHrid - The action whose inputs are wanted
 * @param {number} [numActions] - How many of it
 * @param {Object} [options] - Options
 * @param {Object|null} [options.upgradeBaseAcquisition] - Watch's transient source/target levels and
 *   enhancement bill. An owned source is revalidated before shopping and on inventory changes.
 * @param {number} [options.upgradeItemLevel] - The enhancement level the action's upgrade item
 *   is wanted at. A refinement that retains enhancement is made FROM a base already at the
 *   output's level, so a caller saving towards a ★+12 needs the +12 listing rather than the
 *   +0 one. Defaults to 0, which is every action panel and every plain craft — unchanged.
 * @param {Array<string>|null} [options.claimedBy] - First the reservation owner of a caller that claims this same bill
 *   for longer than the tabs are up: while its claim stands the tabs make none. Neither its claim nor those of the
 *   owners after it are counted against the bill
 * @returns {Promise<void>}
 */
export async function openMissingMaterials(
    actionHrid,
    numActions = 1,
    { upgradeItemLevel = 0, upgradeBaseAcquisition = null, claimedBy = null } = {}
) {
    await handleMissingMaterialsClick(
        actionHrid,
        numActions,
        upgradeItemLevel,
        upgradeBaseAcquisition,
        null,
        claimedBy
    );
}

/** The finite action queue's hold, as a craft bill's `queued` and `queuedBy` fields */
function craftBillQueue() {
    const ignoreQueue = config.getSetting('actions_missingMaterialsButton_ignoreQueue') || false;
    const queuedMap = ignoreQueue ? null : calculateQueuedMaterialsForAction(null);
    return {
        queued: queuedMap ? Object.fromEntries(queuedMap) : {},
        // The same units by queued action, so a plan's claim and its queued step are deducted once
        queuedBy: Object.fromEntries([...(queuedMap || [])].map(([key]) => [key, queuedMap.byAction?.(key)])),
    };
}

/**
 * {@link billShortfall} for crafts alone. For other scripts:
 * `window.Toolasha.Actions.missingMaterialsButton.craftBillShortfall`.
 *
 * @param {Array<{actionHrid: string, numActions: number}>} crafts - As `openCraftBill` takes; repeats allowed
 * @returns {ReturnType<typeof billShortfall>}
 */
export function craftBillShortfall(crafts) {
    return billShortfall({ crafts });
}

/**
 * What a set of crafts and plain items still needs, counted as `openCraftBill`'s tabs count it except where
 * `missing` and `reserved` say otherwise, without opening, claiming or changing anything. For other scripts:
 * `window.Toolasha.Actions.missingMaterialsButton.billShortfall`.
 *
 * One row per item and level: the needs of all crafts and items are summed first and stock is taken off once.
 * Coins are not a row, asked for or not. Crafts read no upgrade slot, so an upgrade item is the +0 stack, as on
 * the tabs.
 *
 * Row fields, all unit counts:
 * - `required`: what the crafts need, with Artisan and the player's rounding applied per craft, plus the items'
 *   counts, their sum rounded up to whole units
 * - `have`: copies at the row's level in the bag
 * - `reserved`: units claimed in the reservation ledger for other work (0 while it is off). A claim held for one of
 *   the crafts asked about (with actions to run) is left out whole, as on that craft's own action panel; the tabs
 *   `openCraftBill` opens do count it
 * - `queued`: units the finite action queue will use, alchemy items and catalysts included (0 with "Ignore queued
 *   actions" on)
 * - `uncollected`: bought on the player's buy orders and waiting to be collected
 * - `onOrder`: unfilled units of the player's open buy orders
 * - `available`: `have` and `uncollected` less what `reserved` and `queued` take, never below 0
 * - `missing`: `max(0, required - available - onOrder)`. The tabs' own count does not take `onOrder` off, nor
 *   `uncollected` above +0
 *
 * @param {Object} [request]
 * @param {Array<{actionHrid: string, numActions: number}>} [request.crafts] - As `openCraftBill` takes; repeats
 *   allowed
 * @param {Array<{itemHrid: string, enhancementLevel?: number, count: number}>} [request.items] - Items wanted as
 *   such; repeats allowed, `count` above 0 and may be fractional
 * @returns {Array<{itemHrid: string, enhancementLevel: number, required: number, have: number, reserved: number,
 *   queued: number, uncollected: number, onOrder: number, available: number, missing: number,
 *   isTradeable: boolean}>|null} Null when the character's items or listings or the game data are not loaded, an
 *   `actionHrid` or `itemHrid` is unknown, `items` is not a list, a `count` is not a positive finite number or an
 *   `enhancementLevel` is not a whole number from 0 up
 */
export function billShortfall(request) {
    const { crafts, items } = request || {};
    const gameData = dataManager.getInitClientData?.();
    if (
        !gameData?.itemDetailMap ||
        !gameData.actionDetailMap ||
        dataManager.isCharacterSwitching ||
        !dataManager.getInventory?.() ||
        !Array.isArray(dataManager.characterData?.myMarketListings)
    ) {
        return null;
    }
    const specs = [];
    for (const craft of crafts || []) {
        if (!craft?.actionHrid || !dataManager.getActionDetails(craft.actionHrid)) return null;
        specs.push({ actionHrid: craft.actionHrid, numActions: craft.numActions });
    }
    if (items && !Array.isArray(items)) return null;
    const wanted = new Map();
    for (const item of items || []) {
        const itemHrid = item?.itemHrid;
        const enhancementLevel = item?.enhancementLevel ?? 0;
        if (!gameData.itemDetailMap[itemHrid]) return null;
        if (!Number.isInteger(enhancementLevel) || enhancementLevel < 0) return null;
        if (!Number.isFinite(item.count) || !(item.count > 0)) return null;
        const key = `${itemHrid}@${enhancementLevel}`;
        const total = wanted.get(key) || { itemHrid, enhancementLevel, count: 0 };
        total.count += item.count;
        wanted.set(key, total);
    }
    // Rounded up once per stack, past float noise (10 lots of 0.1 are 1); a need above 0 never rounds away
    const direct = [...wanted.values()].map((line) => ({
        ...line,
        count: Math.max(1, Math.ceil(line.count - line.count * 1e-12)),
    }));
    const lines = craftBillLines({ crafts: specs, direct, ...craftBillQueue() });
    // A claim held for one of these crafts is this work's own stock
    const forAction = specs.filter((spec) => craftActionsNow(spec) > 0).map((spec) => spec.actionHrid);
    return listMaterials({ lines, forAction })
        .filter((material) => material.itemHrid !== '/items/coin')
        .map((material) => {
            const { itemHrid, required, queued, isTradeable } = material;
            const enhancementLevel = material.enhancementLevel || 0;
            const have = bagCount(itemHrid, enhancementLevel);
            const reserved = material.reserved || 0;
            const order = buyUnitsOnOrder(itemHrid, enhancementLevel, new Set());
            const onOrder = order.units - order.uncollected;
            // Above +0 the tabs leave what is bought and uncollected out of the stock. Here it joins the bag before
            // the claims come off, so a claim larger than the bag takes from it too, as it will once collected
            const uncollected = enhancementLevel > 0 ? order.uncollected : unclaimedBoughtCount(itemHrid);
            const available =
                enhancementLevel > 0 ? Math.max(0, have + uncollected - reserved - queued) : material.available;
            return {
                itemHrid,
                enhancementLevel,
                required,
                have,
                reserved,
                queued,
                uncollected,
                onOrder,
                available,
                missing: Math.max(0, required - available - onOrder),
                isTradeable,
            };
        });
}

/**
 * Open the marketplace on the materials for crafting several things at once.
 *
 * The Consumables panel's craft route for dungeon keys: the entry key and, if
 * asked, the chest key are made by different actions that share materials, so
 * the bill is the SUM of each action's requirement and the stock held is netted
 * off once. Each action's requirement comes from the same calculator the panel
 * button uses, which applies Artisan per craft (rounded per craft, not per unit)
 * — summing the shortfalls instead would net shared materials against stock
 * twice.
 *
 * @param {Array<{actionHrid: string, numActions: number}>} crafts - What to craft and how many actions of each
 * @param {Array<{itemHrid: string, count: number, onOrder?: number}>} [direct] - Items wanted as such, as
 *   required totals (what is held plus what is short), for a caller that wants one list rather than two.
 *   `onOrder` is the resting buy-order units the total was already netted by
 * @returns {Promise<boolean>} Whether the marketplace opened with at least one line
 */
export async function openCraftBill(crafts, direct = []) {
    // A craft that makes an item the player is short of (`keyHrid`, with the count still short as `count`
    // and the item's `perCraft` output) is kept as a description, not a fixed number of actions, so every
    // recount works out how many are still needed (see `craftActionsNow`). `onOrder` is the resting
    // buy-order units that count was already netted by, snapshotted now, before anything awaits.
    const specs = [];
    for (const craft of crafts || []) {
        if (!craft?.actionHrid) continue;
        const short = Math.max(0, Math.floor(Number(craft.count) || 0));
        const onOrder = Math.max(0, Math.floor(Number(craft.onOrder) || 0));
        // A key whose open order covers it (short 0) is kept too: it has no tab at the open and makes one only
        // if that order ends and the recount finds crafts to make
        if (craft.keyHrid && (short > 0 || onOrder > 0)) {
            specs.push({
                actionHrid: craft.actionHrid,
                keyHrid: craft.keyHrid,
                perCraft: Math.max(1, Math.floor(Number(craft.perCraft) || 1)),
                requiredKeys: bagCount(craft.keyHrid) + unclaimedBoughtCount(craft.keyHrid) + short,
                orderCredit: onOrder > 0 ? snapshotOrderCredit(craft.keyHrid, onOrder) : null,
                creditCap: onOrder,
            });
        } else {
            specs.push({ actionHrid: craft.actionHrid, numActions: craft.numActions });
        }
    }
    const bill = {
        crafts: specs,
        direct: (direct || []).map((item) => ({
            itemHrid: item?.itemHrid,
            count: item?.count,
            ...(item?.onOrder ? { onOrder: item.onOrder } : {}),
        })),
        ...craftBillQueue(),
    };
    return openMaterialsList(craftBillLines(bill), { craftBill: specs.some((spec) => spec.keyHrid) ? bill : null });
}

/**
 * Open the marketplace on one Alchemy action's bill for an item, exactly as the Alchemy panel's
 * button does for the panel's selection. Navigation only: nothing is bought.
 *
 * @param {string} itemHrid - The item being alchemized
 * @param {string|null} actionType - The Alchemy tab (coinify, decompose, transmute)
 * @param {number} [numActions] - How many actions to size the bill for
 * @returns {Promise<void>}
 */
export async function openAlchemyMissingMaterials(itemHrid, actionType, numActions = 1) {
    await handleAlchemyMissingMaterialsClick({ itemHrid, actionType, numActions, catalyst: null });
}

export default {
    /** The optional line fields `openMaterialsList` understands, for other scripts to check */
    billLineFields: BILL_LINE_FIELDS,
    initialize,
    openAlchemyMissingMaterials,
    cleanup,
    openMissingMaterials,
    openMaterialsList,
    recountMaterialsList,
    openCraftBill,
    craftBillShortfall,
    billShortfall,
    createNextMaterialControl,
    openBillOwner,
    openTesterShopPage,
};
