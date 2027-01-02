/**
 * House Upgrade Cost Display
 * UI rendering for house upgrade costs
 */

import config from '../../core/config.js';
import marketAPI from '../../api/marketplace.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { pricesMoved } from '../../utils/price-change.js';
import * as houseCostCalculator from '../../utils/house-cost-calculator.js';
import { coinFormatter, formatWithSeparator } from '../../utils/formatters.js';
import dataManager from '../../core/data-manager.js';
import { effectiveInventory, heldInInventory } from '../../utils/inventory-reservations.js';
import { unclaimedBoughtCount } from '../../utils/material-calculator.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { createAutofillManager } from '../../utils/marketplace-autofill.js';
import { testerShopEnabled } from '../../utils/tester-shop.js';
import { craftPlannerHandoff, goalPlanner, missingMaterialsButton } from '../../utils/bundle-bridge.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { planShortfalls } from '../../utils/plan-shortfalls.js';
import domObserver from '../../core/dom-observer.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import {
    createMaterialTab,
    createClearAllTabsControl,
    insertTabInOrder,
    removeMaterialTabs,
    setupMarketplaceCleanupObserver,
    navigateToMarketplace,
    navigateToMarketListingsTab,
    visibleTabsContainer,
    attachRegularTabClearListener,
} from '../../utils/marketplace-tabs.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { maxHouseRoomLevel } from '../../utils/game-maximums.js';

/**
 * The hover for a cost that leans on a vendor price.
 * @param {Array<Object>} materials - From the cost calculator
 * @returns {string} Empty when none of them does
 */
function vendorNoteFor(materials) {
    const names = materials
        .filter((material) => material.vendorPriced)
        .map((material) => houseCostCalculator.getItemName(material.itemHrid));
    return names.length ? houseCostCalculator.vendorPriceNote(names) : '';
}

const PANEL_LAYOUT_STYLE_ID = 'toolasha-house-panel-layout';

/**
 * The one game element this file restyles, and why it has to.
 *
 * `HousePanel_modalContent` is a flex column, so everything in it — the game's
 * own costs, the game's **Build** button, and the section this file appends —
 * is a flex item, and a flex line that asks for more height than the panel has
 * takes the difference back out of its items.
 *
 * That is a fight nobody wins. Whichever item is willing to shrink is the one
 * that gets ruined:
 *
 * - Leave our section shrinkable (`min-height: 0`, added in f094f9adc to stop
 *   the Build button collapsing) and the section is squeezed below its own
 *   contents — measured at 155px around a 352px materials list — so the list,
 *   the total and the marketplace button all render *outside* the section's
 *   rounded border. And the Build button still ends up 11px tall, because
 *   shrinkage is shared out in proportion, not handed to one volunteer.
 * - Make our section refuse to shrink (`flex-shrink: 0`) and the whole deficit
 *   lands on the Build button, whose `overflow: hidden` resolves its automatic
 *   minimum size to zero. It collapses to 0px. That is f094f9adc's bug, back.
 *
 * There is no split of a fixed height that is not somebody's bug, so the fix is
 * to stop the height being fixed. `min-height` beats both `height` and
 * `max-height` at used-value time, so `fit-content` makes the panel grow to
 * hold its items however it was being clamped — a shrunken flex item, a
 * percentage height, a max-height. Nothing has to give, and in Chromium and
 * WebKit the modal's own scroller (`Modal_modalContent`, which is what the
 * game provides for content that runs long) sees the true height and can
 * reach the bottom of it.
 *
 * Firefox is the exception, and it needs a rule of its own — see
 * `SCROLLER_MAX_HEIGHT` below.
 *
 * `min-height: fit-content` alone is not enough outside Chromium. Once
 * `SCROLLER_MAX_HEIGHT` caps the scroller, Firefox and WebKit keep the panel
 * clamped to it (the game's `height: 100%` wins), and the whole deficit lands
 * on the Build button: measured at 0px in both at 390×640 and 360×640 with the
 * list at level 5, and 12.5px in WebKit at 1280×700. So the rule also sets
 * `height: auto` (`PANEL_HEIGHT`): with no percentage to resolve, the panel is
 * as tall as its contents in every engine, and the scroller scrolls it.
 *
 * `:has(.mwi-house-to-level)` is the restore path. The rule only ever matches a
 * house panel that is currently carrying this file's section, so removing the
 * section — a room switch, `removeExistingColumn()`, a game update that renames
 * the class — leaves the panel exactly as the game styles it, with no undo to
 * remember. `disable()` takes the stylesheet out as well.
 *
 * A browser that does not understand `:has()` drops the whole rule, and then
 * `flex-shrink: 0` is left in force with nothing absorbing the deficit — which
 * is exactly the second bullet above, the Build button at 0px. A layout
 * refinement that fails to apply is acceptable; a missing Build button is not,
 * so `applyPanelMinHeightFallback()` sets the same `min-height` inline on those
 * browsers. See `PANEL_MIN_HEIGHT` and `supportsHasSelector()`.
 */
const PANEL_MIN_HEIGHT = 'fit-content';

/**
 * The panel's `height` while it carries this file's section. Replaces the
 * game's `height: 100%`, which Firefox and WebKit resolve against the capped
 * scroller. See the note above `PANEL_MIN_HEIGHT`.
 */
const PANEL_HEIGHT = 'auto';

/**
 * The values the inline fallback will try for `min-height`, in order.
 *
 * The stylesheet only ever needs the first: a browser new enough to understand
 * `:has()` understands unprefixed `fit-content` too. The fallback runs on
 * exactly the browsers that are not, and the band it covers reaches back past
 * unprefixed sizing keywords (Safari before 15.4, Firefox before 94), so it
 * tries the prefixed spellings when the plain one does not take. A value the
 * browser cannot parse leaves `style.minHeight` empty, which is the test.
 */
const PANEL_MIN_HEIGHT_VALUES = [PANEL_MIN_HEIGHT, '-webkit-fit-content', '-moz-fit-content'];

/**
 * The cap this file puts on the game's own scroller (`Modal_modalContent`),
 * Firefox-only in effect but harmless everywhere else.
 *
 * `Modal_modal` (the frame) is `display: grid; grid-template-rows: 100%;
 * max-height: 96%`, no `height`. Chromium and WebKit re-resolve that `100%`
 * row against the max-height-clamped frame, so `Modal_modalContent` — the
 * game's scroller, `overflow: auto` — is stuck inside it. Firefox does not:
 * it sizes the row to the scroller's content instead, so once `fit-content`
 * above lets the panel grow past the frame, the scroller grows with it and
 * hangs 267–338px past the frame at phone widths (314px at 1280×700) — still
 * scrollable, but its bottom, and the Missing Mats button on it, is off
 * screen. Undoing `fit-content` does not help (measured): the deficit just
 * goes back to squeezing the section or the Build button, see above.
 *
 * So the frame's own limit is restated directly on the scroller instead of
 * trusted to flow down through the grid row: 96% mirrors `Modal_modal`'s own
 * `max-height`, and `- 2px` is the frame's 1px top + bottom border. `box-sizing:
 * border-box` puts the scroller's own padding (`Modal_modalContent`'s
 * `padding: var(--spacing-sm)`) inside that cap rather than added on top of
 * it — without it Firefox still overshoots, by the padding (measured 11px).
 * The unit is the visible viewport, same as
 * `--toolasha-visual-viewport-height`'s other use in
 * `action-panel-layout.js`: it tracks the address bar and the on-screen
 * keyboard, which `vh` does not.
 *
 * It is a `max-height`, so a short panel — most of them — never reaches it and
 * renders exactly as before. Measured with this rule: Firefox now keeps the
 * scroller inside the frame and the Missing Mats button on screen at
 * 375×812, 375×640 and 1280×700; Chromium and WebKit are unchanged apart from
 * the frame being 2px shorter, which nothing else here measures against.
 *
 * `:has(.mwi-house-to-level)` self-scopes the same way `PANEL_MIN_HEIGHT`'s
 * rule does, and for the same reason a browser without `:has()` needs a
 * fallback: `applyScrollerMaxHeightFallback()` sets this inline on exactly
 * those browsers (Firefox before 121 is exactly the population this rule
 * exists for), and `clearScrollerMaxHeightFallback()` is its undo.
 */
const SCROLLER_MAX_HEIGHT = 'calc(var(--toolasha-visual-viewport-height, 100vh) * 0.96 - 2px)';

/**
 * The scroller's inline-fallback `padding-bottom`, and what the stylesheet
 * rule below sets it to.
 *
 * A `position: sticky; bottom: 0` footer (see the footer built in
 * `updateCompactCumulativeDisplay`) pins to the padding edge of its nearest
 * scrolling ancestor, not the border edge — so anything below it inside that
 * scroller (here, the scroller's own bottom padding) makes the footer travel
 * those last pixels at the very end of the scroll, and the three engines
 * disagree about how much (measured 2.5px Firefox / 9.6px Chrome / 2.6px
 * WebKit) because they account for that padding differently. There is no
 * single offset that fixes all three, so the padding is removed instead: with
 * nothing below the footer, pinned and resting coincide (measured sub-pixel in
 * all three). Do not reach for a `bottom:` offset here instead.
 */
const SCROLLER_PADDING_BOTTOM_FALLBACK = '0px';

const PANEL_LAYOUT_CSS = `
    [class*="HousePanel_modalContent"]:has(.mwi-house-to-level) {
        height: ${PANEL_HEIGHT};
        min-height: ${PANEL_MIN_HEIGHT};
    }

    [class*="Modal_modalContent"]:has(.mwi-house-to-level) {
        box-sizing: border-box;
        max-height: ${SCROLLER_MAX_HEIGHT};
        padding-bottom: 0;
    }
`;

/**
 * Whether this browser supports `:has()` in a selector, and therefore whether
 * PANEL_LAYOUT_CSS's rule is live.
 *
 * `CSS.supports('selector(…))` asks the browser the question directly, rather
 * than inferring it from a user-agent string. Anything else — no `CSS`, no
 * `CSS.supports`, a `supports` that throws on the `selector()` form — is read
 * as unsupported: falling that way costs one inline style on a browser that did
 * not need it (and which sets the same value the sheet would have), while
 * falling the other way costs the player their Build button.
 *
 * @returns {boolean} True when the `:has()` rule can be relied on.
 */
function supportsHasSelector() {
    try {
        return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('selector(:has(*))');
    } catch {
        return false;
    }
}

/**
 * This feature's owner id for the marketplace tabs it pins, passed to
 * `createMaterialTab` / `createClearAllTabsControl` and to
 * `removeMaterialTabs({ owner })`, so this feature's own tab-strip rebuilds
 * and teardowns never sweep up another feature's pinned tabs.
 */
const TAB_OWNER = 'house-cost';

/** The room whose bill is being drawn or shopped for */
let billRoom = null;

/**
 * Units of a material this house bill can count on: the bag, plus what the player's own buy orders have bought
 * and not yet claimed (as every other missing-materials figure counts them), less other plans' claims (a
 * goal for this room claims the same materials, so it is not one of them).
 * @param {string} itemHrid - Material
 * @returns {number} Units
 */
function heldForHouse(itemHrid) {
    return effectiveInventory(itemHrid, 0, {
        excludeOwner: goalPlanner()?.houseClaimOwners?.(billRoom) || null,
        held: heldInInventory(itemHrid) + unclaimedBoughtCount(itemHrid),
    });
}

/**
 * Hover text for a material that is only enough counting units still waiting on the player's buy orders: the game
 * takes materials from the bag only.
 * @param {string} itemHrid - Material
 * @param {number} required - Units the upgrade takes
 * @returns {string} The note, or '' when the bag covers it or the material is short anyway
 */
function claimNote(itemHrid, required) {
    if (heldForHouse(itemHrid) < required) return '';
    const toClaim = required - heldInInventory(itemHrid);
    return toClaim > 0 ? `${formatWithSeparator(toClaim)} to claim from your buy orders before you can upgrade` : '';
}

class HouseCostDisplay {
    constructor() {
        this.isActive = false;
        this.currentModalContent = null; // Track current modal to detect room switches
        this.isInitialized = false;
        this.currentMaterialsTabs = []; // Track marketplace tabs
        this.cleanupObserver = null; // Marketplace cleanup observer
        this.timerRegistry = createTimerRegistry();
        this.autofillManager = createAutofillManager('MissingMats-Houses');
        this._itemsUpdatedHandler = null; // Inventory change listener
        this._houseRoomsUpdatedHandler = null; // House room level change listener
        this._marketPricesUpdatedHandler = null; // Market quote change listener
        this._marketValuesUpdatedHandler = null; // Game value map listener
        this._cumulativeState = null; // State for refreshing cumulative display
        this._costContext = null; // { houseRoomHrid, currentLevel, targetLevel } for recalculating missing mats
        this._refreshGen = 0; // Generation counter to discard stale async refreshes
    }

    /**
     * Setup settings listeners for feature toggle and color changes
     */
    setupSettingListener() {
        config.onSettingChange('houseUpgradeCosts', (value) => {
            if (value) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });

        // The footer's button follows Iron Cow Mode and the Craft Planner's switch. Deferred, so the planner has
        // had the change first
        for (const key of ['ironCow_enabled', 'craftPlanner']) {
            config.onSettingChange(key, () => {
                setTimeout(() => {
                    if (this.isInitialized) this._refreshCurrentModal();
                }, 0);
            });
        }

        // Materials are priced on the player's Buy side: an open modal reprices when it moves
        for (const key of ['profitCalc_pricingMode', ...PATIENT_TICK_SETTING_KEYS]) {
            config.onSettingChange(key, () => {
                // Not `refresh()`: that only repaints colors, and the open room would keep the old side's prices
                if (this.isInitialized) {
                    this._refreshCurrentModal();
                }
            });
        }
    }

    /**
     * Initialize the display system
     */
    initialize() {
        if (!config.getSetting('houseUpgradeCosts')) {
            return;
        }
        // Two callers — the panel observer's `initialize()` and the setting's
        // own toggle — and neither knows about the other, so a toggle while the
        // observer is up used to register a second pair of bus listeners on top
        // of the first. `disable()` clears the flag, so a real restart still runs.
        if (this.isInitialized) {
            return;
        }

        this.isActive = true;
        this.isInitialized = true;

        // See PANEL_LAYOUT_CSS: lets the game's house panel grow to hold the
        // section this file appends, instead of squeezing it — or the game's
        // Build button — to make room.
        addStyles(PANEL_LAYOUT_CSS, PANEL_LAYOUT_STYLE_ID);

        // Setup cleanup observer for marketplace tabs (consistent with actions feature)
        this.cleanupObserver = setupMarketplaceCleanupObserver(
            () => this.handleMarketplaceCleanup(),
            this.currentMaterialsTabs
        );

        // Listen for inventory changes to refresh the cumulative display
        this._itemsUpdatedHandler = () => this._onInventoryChanged();
        dataManager.on('items_updated', this._itemsUpdatedHandler);
        // A buy order filling moves no inventory until it is claimed, but it is stock the bill counts
        dataManager.on('market_listings_updated', this._itemsUpdatedHandler);

        // Listen for house room level changes to refresh the dropdown and display
        this._houseRoomsUpdatedHandler = () => this._onHouseRoomUpdated();
        dataManager.on('house_rooms_updated', this._houseRoomsUpdatedHandler);

        // The modal's cost columns are a snapshot of the prices at the time it
        // opened. A price feed or a live listing patch can land while it stays
        // open, so redraw that room from the same calculator on each update.
        // A burst that only re-confirmed prices already held moves no bill
        this._marketPricesUpdatedHandler = (change) => {
            if (pricesMoved(change)) this._onMarketPricesUpdated();
        };
        marketAPI.on(this._marketPricesUpdatedHandler);
        // The game's value map prices a material with an empty book and clamps a stale quote, and arrives on its
        // own message that the market listener above never hears (the Houses tile listens for it too)
        this._marketValuesUpdatedHandler = () => this._onMarketPricesUpdated();
        dataManager.on('market_item_values_updated', this._marketValuesUpdatedHandler);

        this.autofillManager.initialize();

        // The House tab's button row: a one-press "pin every room's bill" for
        // the Tester shop, drawn only while that pricing is on
        this._unregisterButtonRow = domObserver.onClass(
            'HouseCostDisplay-ButtonRow',
            'HousePanel_buttonContainer',
            (row) => this.injectAllRoomsButton(row)
        );
    }

    /**
     * Every material every room still needs to reach `targetLevel`, summed.
     *
     * Coins are left out (the shop sells no coins), and so is a room already
     * at or past the target. Inventory is not subtracted here — the tabs net
     * it out themselves, live.
     *
     * @param {number} targetLevel - 1..8
     * @returns {Array<{itemHrid: string, count: number}>}
     */
    allRoomsBill(targetLevel = 8) {
        const map = dataManager.getInitClientData()?.houseRoomDetailMap || {};
        const counts = new Map();
        for (const [roomHrid, detail] of Object.entries(map)) {
            const current = Number(dataManager.getHouseRoomLevel?.(roomHrid)) || 0;
            const costs = detail?.upgradeCostsMap || {};
            for (let level = current + 1; level <= targetLevel; level++) {
                for (const entry of costs[level] ?? costs[String(level)] ?? []) {
                    const count = Number(entry?.count) || 0;
                    if (!entry?.itemHrid || count <= 0 || entry.itemHrid === '/items/coin') continue;
                    counts.set(entry.itemHrid, (counts.get(entry.itemHrid) || 0) + count);
                }
            }
        }
        return [...counts.entries()].map(([itemHrid, count]) => ({ itemHrid, count }));
    }

    /**
     * Add the "all rooms → Lv N" button beside the House tab's own buttons.
     * @param {HTMLElement} row - `HousePanel_buttonContainer`
     */
    injectAllRoomsButton(row) {
        if (!row || row.querySelector('.mwi-house-all-rooms')) return;
        if (!testerShopEnabled()) return;

        const wrap = document.createElement('span');
        wrap.className = 'mwi-house-all-rooms';
        wrap.style.cssText = 'display:inline-flex; align-items:center; gap:4px; margin-left:8px;';

        const level = document.createElement('input');
        level.type = 'number';
        level.min = '1';
        const roomCap = maxHouseRoomLevel();
        level.max = String(roomCap);
        level.value = String(roomCap);
        level.style.cssText =
            'width:40px; text-align:center; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:3px; padding:2px 4px; font-size:12px;';
        level.title = 'Target level for every room';

        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Tester: pin all rooms → Lv';
        button.style.cssText =
            'background:rgba(76,175,80,0.12); border:1px solid #4caf50; color:#8bc34a; border-radius:4px; padding:3px 8px; font-size:12px; cursor:pointer; font-family:inherit;';
        button.title =
            'Pins every material every room still needs to reach the level into the Tester shop strip — one tab per ' +
            'material, counts net of what you hold — ready for Buy next, one press per material.';
        button.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const target = Math.max(1, Math.min(roomCap, parseInt(level.value, 10) || roomCap));
            const lines = this.allRoomsBill(target);
            const openBill = missingMaterialsButton()?.openMaterialsList;
            if (!lines.length) {
                button.textContent = 'Nothing left to buy';
            } else if (typeof openBill === 'function') {
                button.textContent = `Pinning ${lines.length} materials…`;
                try {
                    await openBill(lines, {
                        rooms: Object.keys(dataManager.getInitClientData()?.houseRoomDetailMap || {}),
                    });
                    button.textContent = 'Pinned ✓';
                } catch (error) {
                    console.error('[HouseCostDisplay] Pinning the all-rooms bill failed:', error);
                    button.textContent = 'Failed';
                }
            } else {
                button.textContent = 'Missing-materials module not loaded';
            }
            this.timerRegistry.scheduleTimeout(() => {
                button.textContent = 'Tester: pin all rooms → Lv';
            }, 2500);
        });

        wrap.append(button, level);
        row.appendChild(wrap);
    }

    /**
     * Augment native costs section with market pricing
     * @param {Element} costsSection - The native HousePanel_costs element
     * @param {string} houseRoomHrid - House room HRID
     * @param {Element} modalContent - The modal content element
     */
    async addCostColumn(costsSection, houseRoomHrid, modalContent) {
        const generation = ++this._refreshGen;
        billRoom = houseRoomHrid;
        const previousTargetLevel =
            this._costContext?.houseRoomHrid === houseRoomHrid ? this._costContext.targetLevel : null;
        // Remove any existing augmentation first
        this.removeExistingColumn(modalContent);

        const currentLevel = houseCostCalculator.getCurrentRoomLevel(houseRoomHrid);

        // Don't show if already max level
        if (currentLevel >= maxHouseRoomLevel()) {
            this._cumulativeState = null;
            this._costContext = null;
            return;
        }

        try {
            // Add "Cumulative to Level" section
            const rendered = await this.addCompactToLevel(
                costsSection,
                houseRoomHrid,
                currentLevel,
                previousTargetLevel,
                generation
            );
            if (!rendered) return;

            // The section now carries `flex-shrink: 0`, so the panel has to be
            // allowed to grow. Only needed where PANEL_LAYOUT_CSS's `:has()`
            // rule was dropped — see applyPanelMinHeightFallback().
            this.applyPanelMinHeightFallback(modalContent);

            // Firefox does not clamp the game's own scroller to the frame the
            // way Chromium/WebKit do. Only needed where PANEL_LAYOUT_CSS's
            // second `:has()` rule was dropped — see
            // applyScrollerMaxHeightFallback().
            this.applyScrollerMaxHeightFallback(modalContent);

            // Mark this modal as processed
            this.currentModalContent = modalContent;
        } catch {
            // Silently fail - augmentation is optional
        }
    }

    /**
     * Set the panel's `min-height` and `height` inline on browsers without `:has()`.
     *
     * The stylesheet rule is the primary and stays the primary: where the
     * browser understands `:has()` this does nothing, so the two can never
     * disagree about the panel. Where it does not, the rule was dropped
     * wholesale and this sets the same value the rule would have — the only
     * difference being that an inline style has no self-scoping `:has()` to
     * stop matching, so it has to be taken off by hand in
     * `removeExistingColumn()` and `disable()`.
     *
     * @param {Element} modalContent - The HousePanel_modalContent element
     */
    applyPanelMinHeightFallback(modalContent) {
        if (!modalContent || supportsHasSelector()) {
            return;
        }
        // Firefox before 121 and Safari before 15.4 are in this band, and both
        // engines need `height: auto` — see PANEL_HEIGHT.
        modalContent.style.height = PANEL_HEIGHT;
        for (const value of PANEL_MIN_HEIGHT_VALUES) {
            modalContent.style.minHeight = value;
            if (modalContent.style.minHeight) {
                return;
            }
        }
    }

    /**
     * Take the inline `min-height` and `height` back off the panel.
     *
     * Only clears values this file put there, so a game update that starts
     * setting its own `min-height` or `height` inline is left alone.
     *
     * @param {Element} modalContent - The HousePanel_modalContent element
     */
    clearPanelMinHeightFallback(modalContent) {
        if (!modalContent) {
            return;
        }
        if (PANEL_MIN_HEIGHT_VALUES.includes(modalContent.style.minHeight)) {
            modalContent.style.minHeight = '';
        }
        if (modalContent.style.height === PANEL_HEIGHT) {
            modalContent.style.height = '';
        }
    }

    /**
     * Cap the game's own scroller (`Modal_modalContent`) inline, on browsers
     * without `:has()`.
     *
     * The stylesheet rule is the primary, same as `applyPanelMinHeightFallback`:
     * where `:has()` is understood this does nothing, so the two never disagree
     * about the scroller. Where it is not, PANEL_LAYOUT_CSS's second rule was
     * dropped whole and this sets the same values on the ancestor the rule
     * would have matched — found from `modalContent` rather than the section,
     * since `modalContent` (`HousePanel_modalContent`) sits inside the game's
     * scroller and `closest()` walks up from there past a class name that does
     * not itself contain `Modal_modalContent`. See `SCROLLER_MAX_HEIGHT` and
     * `SCROLLER_PADDING_BOTTOM_FALLBACK`.
     *
     * @param {Element} modalContent - The HousePanel_modalContent element
     */
    applyScrollerMaxHeightFallback(modalContent) {
        if (!modalContent || supportsHasSelector()) {
            return;
        }
        const scroller = modalContent.closest('[class*="Modal_modalContent"]');
        if (!scroller) {
            return;
        }
        scroller.style.boxSizing = 'border-box';
        scroller.style.maxHeight = SCROLLER_MAX_HEIGHT;
        // See SCROLLER_PADDING_BOTTOM_FALLBACK: the sticky footer travels at
        // the end of the scroll if there is padding below it to travel across.
        scroller.style.paddingBottom = SCROLLER_PADDING_BOTTOM_FALLBACK;
    }

    /**
     * Take the inline scroller cap back off.
     *
     * Only clears the exact values this file put there, so a game update that
     * starts setting its own `max-height`, `box-sizing` or `padding-bottom`
     * inline on the scroller is left alone — the same guard
     * `clearPanelMinHeightFallback` uses for `min-height`.
     *
     * @param {Element} modalContent - The HousePanel_modalContent element
     */
    clearScrollerMaxHeightFallback(modalContent) {
        if (!modalContent) {
            return;
        }
        const scroller = modalContent.closest('[class*="Modal_modalContent"]');
        if (!scroller) {
            return;
        }
        if (scroller.style.maxHeight === SCROLLER_MAX_HEIGHT) {
            scroller.style.maxHeight = '';
        }
        if (scroller.style.boxSizing === 'border-box') {
            scroller.style.boxSizing = '';
        }
        if (scroller.style.paddingBottom === SCROLLER_PADDING_BOTTOM_FALLBACK) {
            scroller.style.paddingBottom = '';
        }
    }

    /**
     * Remove existing augmentations
     * @param {Element} modalContent - The modal content element
     */
    removeExistingColumn(modalContent) {
        // Remove all MWI-added elements
        modalContent
            .querySelectorAll('.mwi-house-pricing, .mwi-house-pricing-empty, .mwi-house-total, .mwi-house-to-level')
            .forEach((el) => el.remove());

        // Restore original grid columns
        const itemRequirementsGrid = modalContent.querySelector('[class*="HousePanel_itemRequirements"]');
        if (itemRequirementsGrid) {
            itemRequirementsGrid.style.gridTemplateColumns = '';
        }

        // PANEL_LAYOUT_CSS needs no undo — it is gated on
        // `:has(.mwi-house-to-level)`, so removing the section above has
        // already stopped it matching. The `:has()`-less fallback is the
        // opposite: an inline style scopes itself to nothing, so it has to be
        // taken off here by hand. Done without re-asking whether `:has()` is
        // supported — clearing a value that was never set is free, and gating
        // the undo on the same flag as the do is one more way to leave it
        // behind.
        this.clearPanelMinHeightFallback(modalContent);
        this.clearScrollerMaxHeightFallback(modalContent);
    }

    /**
     * Augment native cost items with market pricing
     * @param {Element} costsSection - Native costs section
     * @param {Object} costData - Cost data from calculator
     */
    async augmentNativeCosts(costsSection, costData) {
        // Find the item requirements grid container
        const itemRequirementsGrid = costsSection.querySelector('[class*="HousePanel_itemRequirements"]');
        if (!itemRequirementsGrid) {
            return;
        }

        // Modify the grid to accept 4 columns instead of 3
        // Native grid is: icon | inventory count | input count
        // We want: icon | inventory count | input count | pricing
        const currentGridStyle = window.getComputedStyle(itemRequirementsGrid).gridTemplateColumns;

        // Add a 4th column for pricing (auto width)
        itemRequirementsGrid.style.gridTemplateColumns = currentGridStyle + ' auto';

        // Find all item containers (these have the icons)
        const itemContainers = itemRequirementsGrid.querySelectorAll('[class*="Item_itemContainer"]');
        if (itemContainers.length === 0) {
            return;
        }

        for (const itemContainer of itemContainers) {
            // Game uses SVG sprites, not img tags
            const svg = itemContainer.querySelector('svg');
            if (!svg) continue;

            // Extract item name from href (e.g., #lumber -> lumber)
            const useElement = svg.querySelector('use');
            const hrefValue = useElement?.getAttribute('href') || useElement?.getAttribute('xlink:href') || '';
            const itemName = hrefValue.split('#')[1];
            if (!itemName) continue;

            // Convert to item HRID
            const itemHrid = `/items/${itemName}`;

            // Find matching material in costData
            let materialData;
            if (itemHrid === '/items/coin') {
                materialData = {
                    itemHrid: '/items/coin',
                    count: costData.coins,
                    marketPrice: 1,
                    totalValue: costData.coins,
                };
            } else {
                materialData = costData.materials.find((m) => m.itemHrid === itemHrid);
            }

            if (!materialData) continue;

            // Skip coins (no pricing needed)
            if (materialData.itemHrid === '/items/coin') {
                // Add empty cell to maintain grid structure
                this.addEmptyCell(itemRequirementsGrid, itemContainer);
                continue;
            }

            // Add pricing as a new grid cell to the right
            this.addPricingCell(itemRequirementsGrid, itemContainer, materialData);
        }
    }

    /**
     * Add empty cell for coins to maintain grid structure
     * @param {Element} grid - The requirements grid
     * @param {Element} itemContainer - The item icon container (badge)
     */
    addEmptyCell(grid, itemContainer) {
        const emptyCell = document.createElement('span');
        emptyCell.className = 'mwi-house-pricing-empty HousePanel_itemRequirementCell__3hSBN';

        // Insert immediately after the item badge
        itemContainer.after(emptyCell);
    }

    /**
     * Add pricing as a new grid cell to the right of the item
     * @param {Element} grid - The requirements grid
     * @param {Element} itemContainer - The item icon container (badge)
     * @param {Object} materialData - Material data with pricing
     */
    addPricingCell(grid, itemContainer, materialData) {
        // Check if already augmented
        const nextSibling = itemContainer.nextElementSibling;
        if (nextSibling?.classList.contains('mwi-house-pricing')) {
            return;
        }

        const inventoryCount = heldForHouse(materialData.itemHrid);
        const hasEnough = inventoryCount >= materialData.count;
        const amountNeeded = Math.max(0, materialData.count - inventoryCount);

        // Create pricing cell
        const pricingCell = document.createElement('span');
        pricingCell.className = 'mwi-house-pricing HousePanel_itemRequirementCell__3hSBN';
        pricingCell.style.cssText = `
            display: flex;
            flex-direction: row;
            align-items: center;
            gap: 8px;
            font-size: 0.75rem;
            color: ${config.COLOR_ACCENT};
            padding-left: 8px;
            white-space: nowrap;
        `;

        const floor = materialData.vendorPriced ? '≥ ' : '';
        pricingCell.innerHTML = `
            <span style="color: ${config.COLOR_TEXT_SECONDARY};">@ ${floor}${coinFormatter(materialData.marketPrice)}</span>
            <span style="color: ${config.COLOR_ACCENT}; font-weight: bold;">= ${floor}${coinFormatter(materialData.totalValue)}</span>
            <span style="color: ${hasEnough ? '#4ade80' : '#f87171'}; margin-left: auto; text-align: right;">${coinFormatter(amountNeeded)}</span>
        `;

        const note = [claimNote(materialData.itemHrid, materialData.count), vendorNoteFor([materialData])]
            .filter(Boolean)
            .join('\n');
        if (note) pricingCell.title = note;

        // Insert immediately after the item badge
        itemContainer.after(pricingCell);
    }

    /**
     * Add total cost below native costs section
     * @param {Element} costsSection - Native costs section
     * @param {Object} costData - Cost data
     */
    addTotalCost(costsSection, costData) {
        const totalDiv = document.createElement('div');
        totalDiv.className = 'mwi-house-total';
        totalDiv.style.cssText = `
            margin-top: 12px;
            padding-top: 12px;
            border-top: 2px solid ${config.COLOR_ACCENT};
            font-weight: bold;
            font-size: 1rem;
            color: ${config.COLOR_ACCENT};
            text-align: center;
        `;
        const vendorNote = vendorNoteFor(costData.materials);
        totalDiv.textContent = `Total Market Value: ${vendorNote ? '≥ ' : ''}${coinFormatter(costData.totalValue)}`;
        if (vendorNote) totalDiv.title = vendorNote;
        costsSection.appendChild(totalDiv);
    }

    /**
     * Add compact "To Level" section
     * @param {Element} costsSection - Native costs section
     * @param {string} houseRoomHrid - House room HRID
     * @param {number} currentLevel - Current level
     * @param {number|null} [targetLevelOverride] - Previously selected target to preserve on refresh
     * @param {number|null} [generation] - Caller generation for rejecting superseded modal renders
     * @returns {Promise<boolean>} Whether this render was current and appended
     */
    async addCompactToLevel(costsSection, houseRoomHrid, currentLevel, targetLevelOverride = null, generation = null) {
        const renderGeneration = generation ?? ++this._refreshGen;
        const section = document.createElement('div');
        section.className = 'mwi-house-to-level';
        // `flex-shrink: 0` replaces the `min-height: 0` that used to sit here.
        // Nothing inside this section bounds its own height any more — the
        // list scrolls with the game's dialog, not on its own — so a section
        // squeezed by the flex line is not saving space, it is spilling its
        // contents out of its own border. It is safe to refuse only because
        // PANEL_LAYOUT_CSS lets the panel grow rather than pushing the deficit
        // onto the game's Build button — the two go together.
        //
        // No bottom padding, border or radius: the footer built in
        // `updateCompactCumulativeDisplay` is `position: sticky; bottom: 0`
        // against the dialog scroller, and it must be the last thing the
        // scroller has — see SCROLLER_PADDING_BOTTOM_FALLBACK. Top and side
        // border/padding are unchanged; the footer's own `padding: 6px 0` and
        // top border are what give it breathing room.
        section.style.cssText = `
            margin-top: 8px;
            padding: 8px 8px 0;
            background: rgba(0, 0, 0, 0.3);
            border-radius: 8px 8px 0 0;
            border: 1px solid ${config.COLOR_BORDER};
            border-bottom: none;
            flex-shrink: 0;
        `;

        // Compact header with inline dropdown
        const headerRow = document.createElement('div');
        headerRow.style.cssText = `
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            margin-bottom: 8px;
        `;

        const label = document.createElement('span');
        label.style.cssText = `
            color: ${config.COLOR_ACCENT};
            font-weight: bold;
            font-size: 0.875rem;
        `;
        label.textContent = 'Cumulative to Level:';

        const dropdown = document.createElement('select');
        dropdown.classList.add('toolasha-select');
        dropdown.style.cssText = `
            padding: 4px 8px;
            background: rgba(0, 0, 0, 0.3);
            border: 1px solid ${config.COLOR_BORDER};
            color: ${config.SCRIPT_COLOR_MAIN};
            border-radius: 4px;
            cursor: pointer;
            font-size: 0.875rem;
        `;

        // Add options
        for (let level = currentLevel + 1; level <= maxHouseRoomLevel(); level++) {
            const option = document.createElement('option');
            option.value = level;
            option.textContent = level;
            dropdown.appendChild(option);
        }

        // Default to next level (currentLevel + 1), retaining the player's
        // selection when an inventory or price update redraws this section.
        const defaultLevel =
            targetLevelOverride > currentLevel && targetLevelOverride <= maxHouseRoomLevel()
                ? targetLevelOverride
                : currentLevel + 1;
        dropdown.value = String(defaultLevel);

        headerRow.appendChild(label);
        headerRow.appendChild(dropdown);
        section.appendChild(headerRow);

        // Cost display container
        const costContainer = document.createElement('div');
        costContainer.className = 'mwi-cumulative-cost-container';
        costContainer.style.cssText = `
            font-size: 0.875rem;
            margin-top: 8px;
            text-align: left;
        `;
        section.appendChild(costContainer);

        // Initial render
        const rendered = await this.updateCompactCumulativeDisplay(
            costContainer,
            houseRoomHrid,
            currentLevel,
            parseInt(dropdown.value),
            renderGeneration
        );
        if (!rendered) return false;

        // Store state for inventory-change refresh
        this._cumulativeState = { costContainer, houseRoomHrid, currentLevel, dropdown };
        this._costContext = { houseRoomHrid, currentLevel, targetLevel: parseInt(dropdown.value) };

        // Update on change
        dropdown.addEventListener('change', async () => {
            this._costContext = { houseRoomHrid, currentLevel, targetLevel: parseInt(dropdown.value) };
            await this.updateCompactCumulativeDisplay(
                costContainer,
                houseRoomHrid,
                currentLevel,
                parseInt(dropdown.value)
            );
        });

        costsSection.parentElement.appendChild(section);
        return true;
    }

    /**
     * Update compact cumulative display
     * @param {Element} container - Container element
     * @param {string} houseRoomHrid - House room HRID
     * @param {number} currentLevel - Current level
     * @param {number} targetLevel - Target level
     * @param {number|null} [generation] - Existing caller generation, or a new one when absent
     * @returns {Promise<boolean>} Whether this calculation was current and rendered
     */
    async updateCompactCumulativeDisplay(container, houseRoomHrid, currentLevel, targetLevel, generation = null) {
        // Concurrent calls (items_updated + house_rooms_updated fire in the same turn)
        // must not interleave clear/append — only the latest call may write to the DOM
        const gen = generation ?? ++this._refreshGen;

        const costData = await houseCostCalculator.calculateCumulativeCost(houseRoomHrid, currentLevel, targetLevel);
        if (gen !== this._refreshGen) return false;
        billRoom = houseRoomHrid;

        // Build into a detached fragment, then clear+append in one synchronous swap
        const fragment = document.createDocumentFragment();

        // Materials list as vertical stack of single-line rows.
        // No height bound and no `overflow-y` of its own: the game's own dialog
        // scroller (`Modal_modalContent`, capped by SCROLLER_MAX_HEIGHT above)
        // is the only scroller here. A second, nested scroller on the list used
        // to fight the dialog's for a swipe or a wheel event, and on a phone a
        // swipe over the rows scrolled the list instead of the dialog.
        const materialsList = document.createElement('div');
        materialsList.className = 'mwi-cumulative-materials-list';
        materialsList.style.cssText = `
            display: flex;
            flex-direction: column;
            gap: 8px;
        `;

        // Coins first
        if (costData.coins > 0) {
            this.appendMaterialRow(materialsList, {
                itemHrid: '/items/coin',
                count: costData.coins,
                totalValue: costData.coins,
            });
        }

        // Materials
        for (const material of costData.materials) {
            this.appendMaterialRow(materialsList, material);
        }

        fragment.appendChild(materialsList);

        // Total and the Missing Mats button live in a footer that is `position:
        // sticky; bottom: 0` against the dialog scroller (its nearest scrolling
        // ancestor, now that the list itself does not scroll) — it rides the
        // bottom of the visible dialog while the list is on screen, then
        // settles at the list's end once you scroll that far. The section's own
        // background is a translucent `rgba(0, 0, 0, 0.3)`, so rows scrolling
        // underneath a sticky footer with the same background would read as
        // overlap; the footer needs an opaque one of its own.
        //
        // A sticky `bottom: 0` element pins to its scroller's padding edge, so
        // anything below it inside that scroller — the section's own bottom
        // padding/border, the scroller's own end padding — makes the footer
        // travel those pixels at the very end of the scroll, and the engines
        // do not even agree by how much (see SCROLLER_PADDING_BOTTOM_FALLBACK).
        // The fix is leaving nothing below it, not a `bottom:` offset, which
        // would fix one engine and miss the other two.
        const footer = document.createElement('div');
        footer.className = 'mwi-cumulative-footer';
        footer.style.cssText = `
            position: sticky;
            bottom: 0;
            z-index: 1;
            padding: 6px 0;
            border-top: 1px solid ${config.COLOR_BORDER};
            background: var(--color-midnight-900, #0a0a12);
        `;

        // Total
        const totalDiv = document.createElement('div');
        totalDiv.style.cssText = `
            margin-top: 12px;
            padding-top: 12px;
            border-top: 2px solid ${config.COLOR_ACCENT};
            font-weight: bold;
            font-size: 1rem;
            color: ${config.COLOR_ACCENT};
            text-align: center;
        `;
        // A material with no price was added as nothing, so the total is only part of the bill and says so
        const unpriced = costData.materials.filter((material) => !(material.marketPrice > 0)).length;
        const vendorNote = vendorNoteFor(costData.materials);
        totalDiv.textContent =
            `Total Market Value: ${vendorNote ? '≥ ' : ''}${coinFormatter(costData.totalValue)}` +
            (unpriced ? ` (+${unpriced} unpriced)` : '');
        if (vendorNote) totalDiv.title = vendorNote;
        footer.appendChild(totalDiv);

        // Add Missing Mats Marketplace button if any materials are missing; whoever cannot buy plans them instead
        const missingMaterials = this.getMissingMaterials(costData);
        if (missingMaterials.length > 0) {
            if (!cannotBuy()) footer.appendChild(this.createMissingMaterialsButton(missingMaterials));
            else if (craftPlannerHandoff()?.isAvailable()) footer.appendChild(this.createPlanButton(costData));
        }

        fragment.appendChild(footer);

        // No scroll position to carry across here: this clear+append is one
        // synchronous swap with no layout in between, so the DIALOG's scrollTop
        // (the only scroller now) is never touched and survives the rebuild on
        // its own. Do not re-add a per-rebuild scroll carry-over for the list —
        // it no longer has a scroll position of its own to carry.
        container.innerHTML = '';
        container.appendChild(fragment);
        return true;
    }

    /**
     * Append material row as single-line compact format
     * @param {Element} container - The container element
     * @param {Object} material - Material data
     */
    appendMaterialRow(container, material) {
        const itemName = houseCostCalculator.getItemName(material.itemHrid);
        const inventoryCount = heldForHouse(material.itemHrid);
        const hasEnough = inventoryCount >= material.count;
        const amountNeeded = Math.max(0, material.count - inventoryCount);
        const isCoin = material.itemHrid === '/items/coin';

        const row = document.createElement('div');
        // `flex-wrap: wrap`: the four columns' min-widths add up to ~550px, far
        // wider than a phone's dialog. Unwrapped, that min-content made the
        // section wider than the panel, and the panel (`align-items: center`)
        // centered it — so it hung off both edges: the count column clipped at
        // the left, where nothing can scroll to it, and the rest scrolling
        // sideways on the right. Wrapped, a narrow dialog moves the price and
        // Missing columns onto a second line; a wide one still fits one line.
        row.style.cssText = `
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
            font-size: 0.875rem;
            line-height: 1.4;
        `;

        // [inv / req] - left side
        const inventorySpan = document.createElement('span');
        inventorySpan.style.cssText = `
            color: ${hasEnough ? 'white' : '#f87171'};
            min-width: 120px;
            text-align: right;
        `;
        inventorySpan.textContent = `${coinFormatter(inventoryCount)} / ${coinFormatter(material.count)}`;
        row.appendChild(inventorySpan);

        // [Badge] Material Name
        const nameSpan = document.createElement('span');
        nameSpan.style.cssText = `
            color: white;
            min-width: 140px;
        `;
        nameSpan.textContent = itemName;
        row.appendChild(nameSpan);

        // @ price = total (skip for coins)
        if (!isCoin) {
            const pricingSpan = document.createElement('span');
            pricingSpan.style.cssText = `
                color: ${config.COLOR_ACCENT};
                min-width: 180px;
            `;
            pricingSpan.textContent =
                material.marketPrice > 0
                    ? `@ ${material.vendorPriced ? '≥ ' : ''}${coinFormatter(material.marketPrice)} = ` +
                      `${material.vendorPriced ? '≥ ' : ''}${coinFormatter(material.totalValue)}`
                    : 'no price';
            row.appendChild(pricingSpan);
        } else {
            // Empty spacer for coins
            const spacer = document.createElement('span');
            spacer.style.minWidth = '180px';
            row.appendChild(spacer);
        }

        // Missing: X - right side
        const missingSpan = document.createElement('span');
        missingSpan.style.cssText = `
            color: ${hasEnough ? '#4ade80' : '#f87171'};
            margin-left: auto;
            text-align: right;
        `;
        missingSpan.textContent = `Missing: ${coinFormatter(amountNeeded)}`;
        row.appendChild(missingSpan);
        const note = [claimNote(material.itemHrid, material.count), vendorNoteFor([material])]
            .filter(Boolean)
            .join('\n');
        if (note) row.title = note;

        container.appendChild(row);
    }

    /**
     * Get missing materials from cost data
     * @param {Object} costData - Cost data from calculator
     * @returns {Array} Array of missing materials in marketplace format
     */
    getMissingMaterials(costData) {
        const gameData = dataManager.getInitClientData();
        const missing = [];

        // Process all materials (skip coins)
        for (const material of costData.materials) {
            // Enhanced items and equipped items cannot be used for house construction
            const have = heldForHouse(material.itemHrid);
            const missingAmount = Math.max(0, material.count - have);

            // Only include if missing > 0
            if (missingAmount > 0) {
                const itemDetails = gameData.itemDetailMap[material.itemHrid];
                if (itemDetails) {
                    missing.push({
                        itemHrid: material.itemHrid,
                        itemName: itemDetails.name,
                        required: material.count,
                        missing: missingAmount,
                        isTradeable: itemDetails.isTradable === true,
                    });
                }
            }
        }

        return missing;
    }

    /**
     * The button that adds the missing materials to the Craft Planner, with what the last press said under it.
     * @param {Object} costData - Cost data from calculator
     * @returns {HTMLElement}
     */
    createPlanButton(costData) {
        const room = billRoom;
        const box = document.createElement('div');
        const button = this.createMissingMaterialsButton(null);
        button.textContent = 'Plan these';
        button.title = 'Add the missing materials to the Craft Planner, to make them.';
        button.dataset.planShortfalls = '1';
        const note = document.createElement('div');
        note.dataset.planNote = '1';
        note.style.cssText = 'margin-top: 6px; font-size: 0.85rem; text-align: center; overflow-wrap: anywhere;';
        const last = this._planNote;
        if (last?.who === dataManager.getCurrentCharacterId?.() && last.room === room) note.textContent = last.text;
        button.addEventListener('click', () => this.planMissingMaterials(costData, room));
        box.append(button, note);
        return box;
    }

    /**
     * Hand what the bill is short of now to the Craft Planner. Coins are not a material to plan.
     * @param {Object} costData - Cost data from calculator
     * @param {string} room - The bill's house room
     */
    async planMissingMaterials(costData, room) {
        const planner = craftPlannerHandoff();
        const who = dataManager.getCurrentCharacterId?.() ?? null;
        if (this._planBusy || !planner?.isAvailable()) return;
        billRoom = room;
        const wanted = new Map(
            this.getMissingMaterials(costData)
                .filter((material) => material.itemHrid !== '/items/coin')
                .map((material) => [material.itemHrid, Math.ceil(material.missing)])
        );
        this._planBusy = true;
        let text;
        try {
            text = await planShortfalls(planner, wanted, who);
        } finally {
            this._planBusy = false;
        }
        if (text === null) return;
        this._planNote = { who: dataManager.getCurrentCharacterId?.(), room, text };
        // The footer may have been rebuilt while the planner saved
        const note =
            this.currentModalContent?.querySelector('[data-plan-note]') ||
            document.querySelector('.mwi-cumulative-footer [data-plan-note]');
        if (note) note.textContent = text;
    }

    /**
     * Create missing materials marketplace button
     * @param {Array} missingMaterials - Array of missing material objects
     * @returns {HTMLElement} Button element
     */
    createMissingMaterialsButton(missingMaterials) {
        const button = document.createElement('button');
        button.style.cssText = `
            width: 100%;
            padding: 10px 16px;
            margin-top: 12px;
            background: linear-gradient(180deg, rgba(91, 141, 239, 0.2) 0%, rgba(91, 141, 239, 0.1) 100%);
            color: #ffffff;
            border: 1px solid rgba(91, 141, 239, 0.4);
            border-radius: 8px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 600;
            text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
            transition: all 0.2s ease;
            box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
        `;
        button.textContent = 'Missing Mats Marketplace';

        // Hover effects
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

        // Click handler (none for the plan button, which borrows the look and adds its own)
        if (missingMaterials) {
            button.addEventListener('click', async () => {
                await this.handleMissingMaterialsClick(missingMaterials);
            });
        }

        return button;
    }

    /**
     * Handle missing materials button click
     * @param {Array} missingMaterials - Array of missing material objects
     */
    async handleMissingMaterialsClick(missingMaterials) {
        // Tester shop priced in: hand the whole bill to the actions module,
        // which opens the shop's Tester tab with a tab per line and arms the
        // buy dialog — the same thing its own button does
        const openBill = missingMaterialsButton()?.openMaterialsList;
        if (testerShopEnabled() && typeof openBill === 'function') {
            const lines = (missingMaterials || []).map((m) => ({
                itemHrid: m.itemHrid,
                count: Number(m.required) > 0 ? Number(m.required) : Number(m.missing) || 0,
            }));
            if (await openBill(lines, { rooms: billRoom ? [billRoom] : [] })) return;
        }

        // Navigate to marketplace
        const success = await this.navigateToMarketplace();
        if (!success) {
            console.error('[HouseCostDisplay] Failed to navigate to marketplace');
            return;
        }

        // Wait for marketplace to settle
        await new Promise((resolve) => {
            this.timerRegistry.scheduleTimeout(resolve, 200);
        });

        // Create custom tabs
        this.createMissingMaterialTabs(missingMaterials);
    }

    /**
     * Navigate to marketplace by clicking navbar
     * @returns {Promise<boolean>} True if successful
     */
    async navigateToMarketplace() {
        // Find marketplace navbar button
        const navButtons = document.querySelectorAll('.NavigationBar_nav__3uuUl');
        const marketplaceButton = Array.from(navButtons).find((nav) => {
            const svg = nav.querySelector('svg[aria-label="navigationBar.marketplace"]');
            return svg !== null;
        });

        if (!marketplaceButton) {
            console.error('[HouseCostDisplay] Marketplace navbar button not found');
            return false;
        }

        // Click button
        marketplaceButton.click();

        // Wait for marketplace to appear
        return await this.waitForMarketplace();
    }

    /**
     * Wait for marketplace panel to appear
     * @returns {Promise<boolean>} True if marketplace appeared
     */
    async waitForMarketplace() {
        const maxAttempts = 50;
        const delayMs = 100;

        for (let i = 0; i < maxAttempts; i++) {
            const tabsContainer = visibleTabsContainer();
            if (tabsContainer) {
                const hasMarketListings = Array.from(tabsContainer.children).some((btn) =>
                    btn.textContent.includes('Market Listings')
                );
                if (hasMarketListings) {
                    return true;
                }
            }

            await new Promise((resolve) => {
                this.timerRegistry.scheduleTimeout(resolve, delayMs);
            });
        }

        console.error('[HouseCostDisplay] Marketplace did not open within timeout');
        return false;
    }

    /**
     * Create custom tabs for missing materials
     * @param {Array} missingMaterials - Array of missing material objects
     */
    createMissingMaterialTabs(missingMaterials) {
        const tabsContainer = visibleTabsContainer();
        if (!tabsContainer) {
            console.error('[HouseCostDisplay] Tabs container not found');
            return;
        }

        // Remove existing custom tabs
        removeMaterialTabs({ owner: TAB_OWNER });

        // Get reference tab
        const referenceTab = Array.from(tabsContainer.children).find((btn) => btn.textContent.includes('My Listings'));
        if (!referenceTab) {
            console.error('[HouseCostDisplay] Reference tab not found');
            return;
        }

        // Enable flex wrapping
        tabsContainer.style.flexWrap = 'wrap';

        // See attachRegularTabClearListener: clears the armed quantity when a
        // *different* native tab is picked, but not on "+ New Buy Listing" /
        // "+ New Sell Listing" — those live in the same flex row but aren't MUI
        // Tabs.
        attachRegularTabClearListener(tabsContainer, () => this.autofillManager.clearQuantity());

        // Create tab for each missing material
        this.billGeneration = (this.billGeneration || 0) + 1;
        this.currentMaterialsTabs.length = 0; // Clear without reassigning (preserves observer reference)
        for (const material of missingMaterials) {
            let tabEl = null;
            const tab = createMaterialTab(
                material,
                referenceTab,
                (_e, mat) => {
                    // Read the current missing quantity from the tab's data attribute,
                    // which is kept up-to-date by the inventory listener.
                    // Armed for this tab's item, so a buy box for anything else is
                    // left alone — the calculation persists between modals
                    this.autofillManager.setPendingCalculation(
                        () => parseInt(tabEl?.getAttribute('data-missing-quantity') || '0', 10),
                        { itemHrid: mat.itemHrid }
                    );
                    // Navigate to marketplace
                    navigateToMarketplace(mat.itemHrid, 0);
                    this._nextControl()?.noteOpened(tabEl);
                },
                {
                    owner: TAB_OWNER,
                    // The tab is still in the row while this runs
                    onDismiss: () => queueMicrotask(() => this._refreshNextControl()),
                }
            );
            tabEl = tab;
            tab.setAttribute('data-item-name', material.itemName);
            insertTabInOrder(tabsContainer, tab, 'material');
            this.currentMaterialsTabs.push(tab);
        }

        const generation = this.billGeneration;
        const next = missingMaterialsButton()?.createNextMaterialControl?.({
            referenceTab,
            getTabs: () => this.currentMaterialsTabs,
            owner: TAB_OWNER,
            isCurrent: () => generation === this.billGeneration,
            arm: (itemHrid, enhancementLevel, quantity) =>
                this.autofillManager.setPendingCalculation(quantity, { itemHrid, enhancementLevel }),
            disarm: (quantity) => this.autofillManager.clearPending(quantity),
        });
        if (next) {
            insertTabInOrder(tabsContainer, next, 'next');
            this.currentMaterialsTabs.push(next);
        }

        // One click, every pinned tab gone, landing back on the plain Market
        // Listings view — same control the action-panel button uses
        const clearAllControl = createClearAllTabsControl(referenceTab, () => this.handleClearAllClick(), {
            owner: TAB_OWNER,
        });
        insertTabInOrder(tabsContainer, clearAllControl, 'close-all');
        this.currentMaterialsTabs.push(clearAllControl);
    }

    /**
     * Handle the "× All" control: the same teardown as leaving the marketplace,
     * plus returning to the native Market Listings tab so the strip that just
     * lost its selected custom tab does not sit on nothing.
     */
    handleClearAllClick() {
        this.handleMarketplaceCleanup();
        navigateToMarketListingsTab();
    }

    /**
     * Handle marketplace cleanup (when leaving marketplace)
     * Called by the marketplace cleanup observer
     */
    handleMarketplaceCleanup() {
        this.billGeneration = (this.billGeneration || 0) + 1;
        removeMaterialTabs({ owner: TAB_OWNER });
        this.currentMaterialsTabs.length = 0; // Clear without reassigning (preserves observer reference)
        this.autofillManager.clearQuantity();
    }

    /** The Next control of the pinned row, if one is drawn */
    _nextControl() {
        return this.currentMaterialsTabs.find((tab) => tab.hasAttribute('data-mwi-next-item'));
    }

    _refreshNextControl() {
        this._nextControl()?.dispatchEvent(new Event('mwi-tabs-updated'));
    }

    /**
     * Refresh colors on existing displays
     */
    refresh() {
        // Update pricing cell colors
        document.querySelectorAll('.mwi-house-pricing').forEach((cell) => {
            cell.style.color = config.COLOR_ACCENT;
            const boldSpan = cell.querySelector('span[style*="font-weight: bold"]');
            if (boldSpan) {
                boldSpan.style.color = config.COLOR_ACCENT;
            }
        });

        // Update total cost colors
        document.querySelectorAll('.mwi-house-total').forEach((total) => {
            total.style.borderTopColor = config.COLOR_ACCENT;
            total.style.color = config.COLOR_ACCENT;
        });

        // Update "To Level" label colors
        document.querySelectorAll('.mwi-house-to-level span[style*="font-weight: bold"]').forEach((label) => {
            label.style.color = config.COLOR_ACCENT;
        });

        // Update cumulative total colors
        document.querySelectorAll('.mwi-cumulative-cost-container span[style*="font-weight: bold"]').forEach((span) => {
            span.style.color = config.COLOR_ACCENT;
        });
    }

    /** Refresh the whole open room display after one of its inputs changes. */
    async _refreshCurrentModal() {
        const modalContent = this.currentModalContent;
        const houseRoomHrid = this._costContext?.houseRoomHrid;
        if (!modalContent?.isConnected || !houseRoomHrid) return false;

        const costsSection = modalContent.querySelector('[class*="HousePanel_costs"]');
        if (!costsSection) return false;
        await this.addCostColumn(costsSection, houseRoomHrid, modalContent);
        return true;
    }

    /** Handle inventory changes — refresh the room, cumulative display and tabs. */
    async _onInventoryChanged() {
        // Update marketplace tabs (visible while shopping)
        this._updateMarketplaceTabs();

        // A house modal can remain open while inventory changes. Rebuild it so
        // the visible material count and missing amount use the new stock.
        if (await this._refreshCurrentModal()) return;

        if (!this._cumulativeState) return;
        const { costContainer, houseRoomHrid, currentLevel, dropdown } = this._cumulativeState;
        // Only refresh if the container is still in the DOM
        if (!costContainer.isConnected) {
            this._cumulativeState = null;
            return;
        }
        await this.updateCompactCumulativeDisplay(costContainer, houseRoomHrid, currentLevel, parseInt(dropdown.value));
    }

    /**
     * Handle house room level changes — refresh the dropdown and cumulative display
     */
    async _onHouseRoomUpdated() {
        // The game's own material list may now describe a different level.
        if (await this._refreshCurrentModal()) return;

        if (!this._cumulativeState) return;
        const { costContainer, houseRoomHrid, dropdown } = this._cumulativeState;
        if (!costContainer.isConnected) {
            this._cumulativeState = null;
            return;
        }

        const newLevel = houseCostCalculator.getCurrentRoomLevel(houseRoomHrid);
        if (newLevel >= maxHouseRoomLevel()) {
            costContainer.innerHTML = '';
            this._cumulativeState = null;
            this._costContext = null;
            return;
        }

        // Remove dropdown options at or below the new current level
        while (dropdown.options.length > 0 && parseInt(dropdown.options[0].value) <= newLevel) {
            dropdown.remove(0);
        }

        if (dropdown.options.length === 0) {
            costContainer.innerHTML = '';
            this._cumulativeState = null;
            this._costContext = null;
            return;
        }

        dropdown.value = dropdown.options[0].value;
        const targetLevel = parseInt(dropdown.value);

        this._cumulativeState.currentLevel = newLevel;
        this._costContext = { houseRoomHrid, currentLevel: newLevel, targetLevel };

        await this.updateCompactCumulativeDisplay(costContainer, houseRoomHrid, newLevel, targetLevel);
    }

    /** Refresh the open room's displayed costs when market prices change. */
    async _onMarketPricesUpdated() {
        await this._refreshCurrentModal();
    }

    /**
     * Update marketplace tab badges when inventory changes.
     * Recalculates missing amounts and updates each tab's display.
     */
    async _updateMarketplaceTabs() {
        if (this.currentMaterialsTabs.length === 0) return;
        if (!this._costContext) return;

        const { houseRoomHrid, currentLevel, targetLevel } = this._costContext;
        const costData = await houseCostCalculator.calculateCumulativeCost(houseRoomHrid, currentLevel, targetLevel);
        billRoom = houseRoomHrid;
        const updatedMaterials = this.getMissingMaterials(costData);

        for (const tab of this.currentMaterialsTabs) {
            const itemHrid = tab.getAttribute('data-item-hrid');
            // The "× All" control shares this list and has a badge, but no material
            if (!itemHrid) continue;
            const material = updatedMaterials.find((m) => m.itemHrid === itemHrid);

            const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
            if (!badgeSpan) continue;

            let statusColor;
            let statusText;
            let displayName = tab.getAttribute('data-item-name') || itemHrid;

            if (!material) {
                statusColor = '#4ade80';
                statusText = 'Complete';
            } else if (!material.isTradeable) {
                statusColor = '#888888';
                statusText = 'Not Tradeable';
                displayName = material.itemName;
            } else {
                statusColor = '#ef4444';
                statusText = `Missing: ${formatWithSeparator(material.missing)}`;
                displayName = material.itemName;
            }

            const titleCaseName = displayName
                .split(' ')
                .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
                .join(' ');

            badgeSpan.innerHTML = `
                <div style="text-align: center;">
                    <div>${titleCaseName}</div>
                    <div style="font-size: 0.75em; color: ${statusColor};">
                        ${statusText}
                    </div>
                </div>
            `;

            tab.setAttribute('data-missing-quantity', material ? material.missing.toString() : '0');
        }
        this._refreshNextControl();
    }

    /**
     * Disable the feature
     */
    disable() {
        // Invalidate any pending calculation before removing its existing UI.
        this._refreshGen += 1;
        removeStyles(PANEL_LAYOUT_STYLE_ID);
        this._unregisterButtonRow?.();
        this._unregisterButtonRow = null;
        document.querySelectorAll('.mwi-house-all-rooms').forEach((el) => el.remove());
        // Remove all MWI-added elements
        document
            .querySelectorAll('.mwi-house-pricing, .mwi-house-pricing-empty, .mwi-house-total, .mwi-house-to-level')
            .forEach((el) => el.remove());

        // Restore all grid columns
        document.querySelectorAll('[class*="HousePanel_itemRequirements"]').forEach((grid) => {
            grid.style.gridTemplateColumns = '';
        });

        // Removing the stylesheet above is enough for the `:has()` rules; the
        // `:has()`-less fallbacks' inline styles have to come off every panel.
        document.querySelectorAll('[class*="HousePanel_modalContent"]').forEach((panel) => {
            this.clearPanelMinHeightFallback(panel);
            this.clearScrollerMaxHeightFallback(panel);
        });

        // Clean up marketplace tabs and observer
        this.handleMarketplaceCleanup();
        if (this.cleanupObserver) {
            this.cleanupObserver();
            this.cleanupObserver = null;
        }

        // Remove inventory listener
        if (this._itemsUpdatedHandler) {
            dataManager.off('items_updated', this._itemsUpdatedHandler);
            dataManager.off('market_listings_updated', this._itemsUpdatedHandler);
            this._itemsUpdatedHandler = null;
        }

        // Remove house room listener
        if (this._houseRoomsUpdatedHandler) {
            dataManager.off('house_rooms_updated', this._houseRoomsUpdatedHandler);
            this._houseRoomsUpdatedHandler = null;
        }

        if (this._marketPricesUpdatedHandler) {
            marketAPI.off(this._marketPricesUpdatedHandler);
            this._marketPricesUpdatedHandler = null;
        }

        if (this._marketValuesUpdatedHandler) {
            dataManager.off('market_item_values_updated', this._marketValuesUpdatedHandler);
            this._marketValuesUpdatedHandler = null;
        }

        this._cumulativeState = null;
        this._costContext = null;

        this.autofillManager.cleanup();
        this.timerRegistry.clearAll();

        this.currentModalContent = null;
        this.isActive = false;
        this.isInitialized = false;
    }
}

const houseCostDisplay = new HouseCostDisplay();
houseCostDisplay.setupSettingListener();

export default houseCostDisplay;
