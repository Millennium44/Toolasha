/**
 * Enhancement Display
 *
 * Displays enhancement calculations in the enhancement action panel.
 * Shows expected attempts, time, and protection items needed.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import {
    calculateEnhancement,
    calculateSuccessMultiplier,
    BASE_SUCCESS_RATES,
    blessedMirrorChance,
    protectionKeepChance,
} from '../../utils/enhancement-calculator.js';
import { MIN_ACTION_TIME_SECONDS } from '../../utils/profit-constants.js';
import { timeReadable, formatLargeNumber } from '../../utils/formatters.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { testerShopEnabled, testerGearPrice, MIRROR_HRID } from '../../utils/tester-shop.js';
import storage from '../../core/storage.js';
import { loadWhenReady } from '../../utils/deferred-load.js';
import { missingMaterialsButton } from '../../utils/bundle-bridge.js';
import { calculatePriceAfterTax, resolveItemPrice } from '../../utils/profit-helpers.js';
import {
    chooseProtectionOptions,
    protectionCandidates,
    sweepProtectFromMemo,
} from '../../utils/enhancement-protect-sweep.js';
import { runningAction } from '../../utils/combat-actions.js';
import {
    priceAtLevel,
    priceBase,
    priceGuarded,
    priceMaterial,
    priceMirror,
    priceProtection,
} from '../../utils/enhancement-input-pricing.js';
import { effectiveInventory } from '../../utils/inventory-reservations.js';
import { estimateUnlimitedAction, formatEnhancingUnlimitedText } from './unlimited-action-estimate.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { findEnhancingInput } from '../../utils/enhancing-inputs.js';
import { cheapestWithMirror } from '../../utils/mirror-route.js';
import { getIconHref, getItemHridFromName } from '../../utils/game-lookups.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import {
    ensureEnhancementMobileStyles,
    releaseEnhancementMobileStyles,
    placeCalculator,
} from './enhancement-mobile-layout.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL } from '../../utils/game-maximums.js';
import { multipliesActionExperience } from '../../utils/action-experience.js';

/**
 * Format a number with thousands separator and 2 decimal places
 * @param {number} num - Number to format
 * @returns {string} Formatted number (e.g., "1,234.56")
 */
/** Where the calculator's folded sub-sections are remembered (the `settings` store; device-local, listed in `LOCAL_ONLY_KEY_PREFIXES`) */
const FOLDS_KEY = 'enhancementCalcFolds';

/**
 * Which calculator sub-sections the player has folded, `{stats, costs}`; true means folded. Module-level so a
 * fold survives an item change and a redraw (every redraw builds a fresh container), and saved so it survives
 * a reload. A section absent from it is open.
 *
 * @type {Object<string, boolean>}
 */
let sectionFolded = {};

// Not read at module scope: IndexedDB opens after the libraries evaluate. When the read lands, a calculator
// already on screen is folded to match, since it was drawn open
loadWhenReady(
    FOLDS_KEY,
    'settings',
    (saved) => {
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
        // A fold the player made before the read landed wins over the stored one
        sectionFolded = { ...saved, ...sectionFolded };
        const live = typeof document === 'undefined' ? null : document.getElementById('mwi-enhancement-stats');
        if (live) applyFolds(live);
    },
    'the enhancement calculator folds'
);

/**
 * A sub-section title that folds its body. The caret and the label are the click target; anything a caller
 * puts beside it (the expand button) is not.
 * @param {string} key - `stats` or `costs`
 * @param {string} label - The title text
 * @returns {string} Markup
 */
function foldTitle(key, label) {
    return (
        `<div class="mwi-enh-fold" data-enh-fold="${key}" role="button" tabindex="0" aria-expanded="true" ` +
        'style="color: #ffa500; font-weight: bold; font-size: 0.95em; cursor: pointer; user-select: none;" ' +
        'title="Click to fold or unfold">' +
        '<span class="mwi-enh-fold-caret" style="display: inline-block; width: 1em; color: #888;">▾</span>' +
        `${label}</div>`
    );
}

/**
 * Show each sub-section the way the remembered fold says.
 * @param {HTMLElement} container - The calculator container
 */
function applyFolds(container) {
    container.querySelectorAll('.mwi-enh-fold').forEach((title) => {
        const key = title.dataset.enhFold;
        const folded = sectionFolded[key] === true;
        const body = container.querySelector(`[data-enh-fold-body="${key}"]`);
        if (body) body.style.display = folded ? 'none' : '';
        title.setAttribute('aria-expanded', folded ? 'false' : 'true');
        const caret = title.querySelector('.mwi-enh-fold-caret');
        if (caret) caret.textContent = folded ? '▸' : '▾';
    });
}

/** Remember the folds across reloads. A failed write leaves the fold held for this session */
async function saveFolds() {
    try {
        await storage.setJSON(FOLDS_KEY, sectionFolded, 'settings');
    } catch (error) {
        console.error('[EnhancementDisplay] Saving the calculator folds failed:', error);
    }
}

function formatAttempts(num) {
    return new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(num);
}

/**
 * Get protection item HRID from the Protection slot in the UI
 * @param {HTMLElement} panel - Enhancement action panel element
 * @returns {string|null} Protection item HRID or null if none equipped
 */
export function getProtectionItemFromUI(panel) {
    try {
        // Find the protection item container using the specific class
        const protectionContainer = panel.querySelector('[class*="protectionItemInputContainer"]');

        if (!protectionContainer) {
            return null;
        }

        // The item sprite in the slot. Item icons often carry the sprite id on `xlink:href` alone, so
        // a plain `use[href]` selector misses them and the slot reads as empty
        const href = getIconHref(protectionContainer, 'items_sprite');

        if (!href) {
            // An item the game has no artwork for yet is drawn as its name alone; an empty slot has neither
            const name = protectionContainer.querySelector('[class*="Item_name"]')?.textContent.trim();
            return name ? getItemHridFromName(name) : null;
        }

        // Extract item name after the # (fragment identifier)
        // Format: /static/media/items_sprite.{hash}.svg#mirror_of_protection
        const match = href.match(/#(.+)$/);

        if (match) {
            const itemName = match[1];
            const hrid = `/items/${itemName}`;
            return hrid;
        }

        return null;
    } catch (error) {
        console.error('[Toolasha] Error detecting protection item:', error);
        return null;
    }
}

/**
 * The enhancement level of the stack in the Protection slot, off its level badge. The game
 * spends an exact stack (hrid + level), and the slot draws a "+N" badge only above +0.
 * @param {HTMLElement} panel - Enhancement action panel element
 * @returns {number} The level, 0 when the slot is empty or shows no badge
 */
export function getProtectionItemLevelFromUI(panel) {
    const badge = panel
        .querySelector('[class*="protectionItemInputContainer"] [class*="Item_enhancementLevel"]')
        ?.textContent.trim()
        .match(/^\+(\d+)$/);
    return badge ? parseInt(badge[1], 10) : 0;
}

/**
 * Calculate and display enhancement statistics in the panel
 * @param {HTMLElement} panel - Enhancement action panel element
 * @param {string} itemHrid - Item HRID (e.g., "/items/cheese_sword")
 */
export async function displayEnhancementStats(panel, itemHrid) {
    try {
        if (!config.getSetting('enhanceSim')) {
            // Remove existing calculator if present
            const existing = panel.querySelector('#mwi-enhancement-stats');
            if (existing) {
                existing.remove();
            }
            releaseEnhancementMobileStyles();
            return;
        }

        // Get game data
        const gameData = dataManager.getInitClientData();

        // Get item details directly (itemHrid is passed from panel observer)
        const itemDetails = gameData.itemDetailMap[itemHrid];
        if (!itemDetails) {
            return;
        }

        // Get auto-detected enhancing parameters
        const params = getEnhancingParams();

        // Read Protect From Level from UI (the Current Action tab shows it as read-only text)
        const protectFromLevel = getProtectFromLevelFromUI(panel) || runningPanelLevel(panel, 'protectFrom') || 0;

        // Minimum protection level is 2 (dropping from +2 to +1)
        // Protection at +1 is meaningless (would drop to +0 anyway)
        const effectiveProtectFrom = protectFromLevel < 2 ? 0 : protectFromLevel;

        // Detect protection item once (avoid repeated DOM queries)
        const protectionItemHrid = getProtectionItemFromUI(panel);

        // Build speed breakdown from params (respects manual override)
        const itemLevel = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.itemLevel || 0;
        const levelAdvantage = params.enhancingLevel > itemLevel ? (params.enhancingLevel - itemLevel) / 100 : 0;
        // A Labyrinth scroll's speed comes with the bench (auto and manual alike; the Pro kit has none)
        const personalSpeed = (params.personalSpeedBonus || 0) / 100;
        const speedBreakdown = {
            equipment: (params.equipmentSpeedBonus || 0) / 100,
            house: (params.houseSpeedBonus || 0) / 100,
            community: (params.communitySpeedBonus || 0) / 100,
            consumable: (params.teaSpeedBonus || 0) / 100,
            // MooPass, guild and achievement speed: applied by the game, counted by the tracker
            other: (params.otherSpeedBonus || 0) / 100,
            personal: personalSpeed,
            levelAdvantage,
            total:
                (params.equipmentSpeedBonus || 0) / 100 +
                (params.houseSpeedBonus || 0) / 100 +
                (params.communitySpeedBonus || 0) / 100 +
                (params.teaSpeedBonus || 0) / 100 +
                (params.otherSpeedBonus || 0) / 100 +
                personalSpeed +
                levelAdvantage,
        };
        const actionDetails = dataManager.getActionDetails('/actions/enhancing/enhance');
        const baseTime = actionDetails?.baseTimeCost ? actionDetails.baseTimeCost / 1e9 : 12;
        const perActionTime = Math.max(MIN_ACTION_TIME_SECONDS, baseTime / (1 + speedBreakdown.total));

        // Format and inject display
        const html = formatEnhancementDisplay(
            panel,
            params,
            perActionTime,
            baseTime,
            itemDetails,
            effectiveProtectFrom,
            itemDetails.enhancementCosts || [],
            protectionItemHrid,
            speedBreakdown
        );
        injectDisplay(panel, html);

        // The sweep's protection picker lives in the container injectDisplay just rebuilt, so its
        // listener goes with that node on the next render
        const pick = panel.querySelector('.mwi-protsweep-pick');
        if (pick) {
            pick.addEventListener('change', () => {
                if (pick.value) protectPicks.set(itemHrid, pick.value);
                else protectPicks.delete(itemHrid);
                displayEnhancementStats(panel, itemHrid);
            });
        }

        // Attach mode toggle button handler
        const modeToggleBtn = panel.querySelector('#mwi-enhance-mode-toggle');
        if (modeToggleBtn) {
            modeToggleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                config.toggleSetting('enhanceSim_autoDetect');
                displayEnhancementStats(panel, itemHrid);
            });
        }
    } catch (error) {
        console.error('[Toolasha] ❌ Error displaying enhancement stats:', error);
        console.error('[Toolasha] Error stack:', error.stack);
    }
}

/**
 * The panel's Philosopher's Mirror column.
 *
 * A mirror turns a +(L-1) and a +(L-2) into a +L, and the game only runs one on an item at +2 or
 * above, so the first level it can make is +3. Both items it combines had to be bought as base
 * items first, while the Total Cost column is what it takes to climb from a base item the player
 * already holds. Comparing the mirror route's two enhancement bills against that one left the
 * second base item out, so the mirror always looked one base item cheaper than it is. And each
 * route's inputs are the cheapest way to hold them, mirrored or not, so the saving compounds.
 *
 * The summary (start level and savings) stops at `toLevel`, the player's target: a saving quoted
 * to +20 is a figure for a level almost nobody reaches. Each level's route depends only on the
 * levels below it, so the per-level entries are the same whatever the cap.
 *
 * @param {number[]} costs - Total Cost column: index L-1 is the cost to climb a held +0 to +L
 * @param {number} basePrice - What one copy the mirror eats costs at +0: the item itself, or for a refined
 *   item its unrefined base. The held item's own price cancels out, being in both routes
 * @param {number} mirrorPrice - What one Philosopher's Mirror costs
 * @param {number} [toLevel] - Level the summary is taken to (default: the last level in `costs`)
 * @param {number} [blessedChance=0] - Chance a mirror success is +2 (Blessed Tea), see `cheapestWithMirror`
 * @param {boolean} [baseAssumed=false] - The copy's price is the untradable-cape setting's answer, so 0 is
 *   what it counts as and not a missing price
 * @returns {{levels: Array<{mirrorCost: number|null, isMirrorCheaper: boolean}|undefined>,
 *   mirrorStartLevel: number|null, totalSavings: number, toLevel: number,
 *   savingsLevel: number|null}} `levels` is indexed like `costs`; `mirrorCost` is on the Total
 *   Cost column's footing (the held base item not counted), and null when the base item or the
 *   mirror has no price — a route missing one of its inputs would be quoted too cheap, which is
 *   worse than no quote. `mirrorStartLevel` and `totalSavings` cover levels up to `toLevel` only;
 *   `totalSavings` is the saving at `savingsLevel`, the highest mirror-cheaper level up to it
 */
export function mirrorCostColumn(
    costs,
    basePrice,
    mirrorPrice,
    toLevel = costs.length,
    blessedChance = 0,
    baseAssumed = false
) {
    const cap = Number.isFinite(toLevel) ? Math.max(1, Math.min(costs.length, Math.floor(toLevel))) : costs.length;
    const levels = new Array(costs.length);
    if (!(basePrice > 0 || (baseAssumed && basePrice === 0)) || !(mirrorPrice > 0)) {
        for (let level = 3; level <= costs.length; level++) {
            levels[level - 1] = { mirrorCost: null, isMirrorCheaper: false };
        }
        return { levels, mirrorStartLevel: null, totalSavings: 0, toLevel: cap };
    }
    // A level whose conventional cost is unpriced (null: its protection has no quote) has nothing to be
    // weighed against, so it is never called mirror-cheaper and no saving is quoted from it
    const comparable = (level) => Number.isFinite(costs[level - 1]);
    // best[L]: the cheapest way to hold a +L, its base item included
    const ordinary = [basePrice];
    for (let level = 1; level <= costs.length; level++) {
        ordinary[level] = comparable(level) ? basePrice + costs[level - 1] : Infinity;
    }
    const { mirrorTotals } = cheapestWithMirror(ordinary, mirrorPrice, blessedChance);

    let mirrorStartLevel = null;
    for (let level = 3; level <= costs.length; level++) {
        // A route built only from unpriced levels never finds a finite total: that is no quote, not "∞"
        const mirrorCost = Number.isFinite(mirrorTotals[level]) ? mirrorTotals[level] - basePrice : null;
        const isMirrorCheaper = comparable(level) && mirrorCost !== null && mirrorCost < costs[level - 1];
        levels[level - 1] = { mirrorCost, isMirrorCheaper };
        if (isMirrorCheaper && mirrorStartLevel === null && level <= cap) mirrorStartLevel = level;
    }

    // Quoted at the highest mirror-cheaper level up to the cap. At the cap itself the mirror may be
    // dearer even though it is cheaper below it, and the saving there would read as zero.
    let savingsLevel = null;
    for (let level = cap; level >= 3; level--) {
        if (levels[level - 1]?.isMirrorCheaper) {
            savingsLevel = level;
            break;
        }
    }
    const totalSavings = savingsLevel !== null ? costs[savingsLevel - 1] - levels[savingsLevel - 1].mirrorCost : 0;
    return { levels, mirrorStartLevel, totalSavings, toLevel: cap, savingsLevel };
}

/**
 * Generate costs by level table HTML for all 20 enhancement levels
 * @param {HTMLElement} panel - Enhancement action panel element
 * @param {Object} params - Enhancement parameters
 * @param {number} itemLevel - Item level being enhanced
 * @param {number} protectFromLevel - Protection level from UI
 * @param {Array} enhancementCosts - Array of {itemHrid, count} for materials
 * @param {string|null} protectionItemHrid - Protection item HRID (cached, avoid repeated DOM queries)
 * @param {number} perActionTime - Seconds per attempt
 * @param {number|null} targetLevel - The panel's Target Level; the mirror banner and summary stop
 *   there (+20 when it cannot be read)
 * @returns {{html: string, mirrorSummary: {priced: boolean, mirrorStartLevel: number|null,
 *   totalSavings: number, targetLevel: number, isPhilosopherMirror: boolean}}} The table, and the
 *   Philosopher's Mirror route against its Total Cost column whatever the slot holds
 */
function generateCostsByLevelTable(
    panel,
    params,
    itemDetails,
    protectFromLevel,
    enhancementCosts,
    protectionItemHrid,
    perActionTime,
    targetLevel
) {
    const lines = [];
    const gameData = dataManager.getInitClientData();
    const itemLevel = itemDetails.itemLevel || 1;
    // A Philosopher's Mirror in the slot is not a protect-from item: the protected run, which the mirror route is
    // weighed against, is priced as with an empty slot (the sweep's rule too), never with free protection
    const slotProtector = protectionItemHrid === MIRROR_HRID ? null : protectionItemHrid;
    // An enhanced copy in the slot is priced at its own level
    const slotLevel = slotProtector ? getProtectionItemLevelFromUI(panel) : 0;
    // A protect-from setting with an empty slot still protects: the run is priced with the cheapest protection
    // item that would work (the item itself, Mirror of Protection, the item's own list), and labeled as assumed
    const assumedProtection = protectFromLevel >= 2 && !slotProtector ? priceProtection(itemDetails.hrid || '') : null;
    // The XP formula keys on the item's own level - the same reading calculateSuccessXP
    // takes. Falling back to a level *requirement* answered with whatever skill the item
    // happens to gate on, which is a different number and made the panel and the tooltip
    // quote different XP for one item.
    const xpBaseLevel = itemDetails.itemLevel || 0;
    const wisdomDecimal = params.experienceBonus / 100;

    lines.push('<div style="margin-top: 12px; background: rgba(0,0,0,0.2); padding: 8px; border-radius: 4px;">');
    lines.push('<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">');
    lines.push(foldTitle('costs', 'Costs by Enhancement Level:'));
    lines.push(
        `<button id="mwi-expand-costs-table-btn" style="background: ${BUTTON_LOOK.quiet.rest}; border: none; color: ${GAME_COLORS.text}; cursor: pointer; font-size: 18px; font-weight: bold; padding: 4px 10px; border-radius: var(--radius-sm, 0.25rem); transition: all 0.15s ease;" title="View full table">⤢</button>`
    );
    lines.push('</div>');
    lines.push('<div data-enh-fold-body="costs">');

    // Calculate costs for each level
    const costData = [];
    for (let level = 1; level <= 20; level++) {
        // Protection only applies when target level reaches the protection threshold
        const effectiveProtect = protectFromLevel >= 2 && level >= protectFromLevel ? protectFromLevel : 0;

        const chainArgs = {
            enhancingLevel: params.enhancingLevel,
            houseLevel: params.houseLevel,
            toolBonus: params.toolBonus,
            speedBonus: params.speedBonus,
            itemLevel: itemLevel,
            targetLevel: level,
            blessedTea: params.teas.blessed,
            guzzlingBonus: params.guzzlingBonus,
            // The real double-jump chance, read from item data by getEnhancingParams. Leaving
            // it out silently pinned the chain to the 1% stand-in the calculator defaults to.
            blessedTeaBonus: params.blessedTeaBonus,
            // Conservation keeps a protection item a failure would consume (never a Philosopher's Mirror)
            conservation: protectionKeepChance(params.conservation, slotProtector),
        };
        const calc = calculateEnhancement({ ...chainArgs, protectFrom: effectiveProtect });

        // Calculate material cost breakdown
        let materialCost = 0;
        let materialUnpriced = false;
        const materialBreakdown = {};

        if (enhancementCosts && enhancementCosts.length > 0) {
            enhancementCosts.forEach((cost) => {
                const itemDetail = gameData.itemDetailMap[cost.itemHrid];
                const itemPrice = materialUnitPrice(cost.itemHrid);
                // No ask and no recipe leaves the material unpriced: its cost is left out of the
                // total rather than booked as free or at the vendor price
                const itemUnpriced = !(itemPrice > 0) && cost.count > 0;
                if (itemUnpriced) materialUnpriced = true;

                const quantity = cost.count * calc.attempts; // Use exact decimal attempts
                const itemCost = quantity * itemPrice;
                materialCost += itemCost;

                // Store breakdown by item name with quantity and unit price
                const itemName = itemDetail?.name || cost.itemHrid;
                materialBreakdown[itemName] = {
                    cost: itemCost,
                    quantity: quantity,
                    unitPrice: itemPrice,
                    unpriced: itemUnpriced,
                };
            });
        }

        // Add protection item cost
        let protectionCost = 0;
        let protectionUnpriced = false;
        const usesAssumed = !slotProtector && Boolean(assumedProtection) && effectiveProtect > 0;
        if (calc.protectionCount > 0 && (usesAssumed || slotProtector)) {
            const pricedHrid = usesAssumed ? assumedProtection.itemHrid : slotProtector;
            const protectionItemDetail = pricedHrid ? gameData.itemDetailMap[pricedHrid] : null;
            // The one shared protection rule: the profit resolver's price through the inflation guard,
            // so this table, the sweep's options and the tooltip read one number. No quote leaves the
            // protection unpriced - the vendor price is far below what one costs to buy, and a low
            // number there reads as a cheap run
            // A partial craft bill is a lower bound, unpriced like a partial material
            const protectionPrice = usesAssumed
                ? (!assumedProtection.partial && assumedProtection.price) || 0
                : slotProtectionPrice(slotProtector, itemDetails.hrid, slotLevel);
            protectionUnpriced = !(protectionPrice > 0);

            protectionCost = calc.protectionCount * protectionPrice;
            const protectionName = pricedHrid ? protectionItemDetail?.name || pricedHrid : 'a protection item';
            const protectionLabel = usesAssumed
                ? `assumes ${protectionName}`
                : slotLevel > 0
                  ? `${protectionName} +${slotLevel}`
                  : protectionName;
            materialBreakdown[protectionLabel] = {
                cost: protectionCost,
                quantity: calc.protectionCount,
                unitPrice: protectionPrice,
                unpriced: protectionUnpriced,
            };
        }

        const totalCost = materialCost + protectionCost;

        // What the mirror route is weighed against: this protected run, priced with the slot's item or the
        // assumed cheapest one. An unpriced protection or material leaves no footing at all
        const mirrorFootingCost = protectionUnpriced || materialUnpriced ? null : totalCost;

        // Override time with buff-map-based per-action time (authoritative source)
        const totalTime = perActionTime * calc.attempts;

        // Calculate XP/hr for this target level
        let totalXP = 0;
        if (calc.visitCounts && totalTime > 0) {
            for (let i = 0; i < level; i++) {
                const visits = calc.visitCounts[i];
                const successRate = calc.successRates[i].actualRate / 100;
                const enhMult = i === 0 ? 1.0 : i + 1;
                const successXP = Math.floor(1.4 * (1 + wisdomDecimal) * enhMult * (10 + xpBaseLevel));
                const failXP = Math.floor(successXP * 0.1);
                totalXP += visits * (successRate * successXP + (1 - successRate) * failXP);
            }
            // Epiphany (talisman): a chance of double XP on an action
            totalXP *= 1 + (params.epiphany || 0);
        }
        const xpPerHour = totalTime > 0 ? Math.round((totalXP / totalTime) * 3600) : 0;

        costData.push({
            level,
            attempts: calc.attempts, // Use exact decimal attempts
            protection: calc.protectionCount,
            time: totalTime,
            xpPerHour,
            cost: totalCost,
            protectionUnpriced,
            materialUnpriced,
            mirrorFootingCost,
            breakdown: materialBreakdown,
        });
    }

    // Philosopher's Mirror route. Computed whatever the slot holds, so the protect-from sweep can
    // set it beside the protect-from plans; the column and banner below still draw only when the
    // mirror is in the slot
    const isPhilosopherMirror = protectionItemHrid === '/items/philosophers_mirror';
    // Mirror and base copy: the shared guarded profit price, the one the tooltip and the tracker book
    const mirrorPrice = priceMirror().price || 0;
    // A mirror on a refined item eats plain copies of its unrefined base (`baseItemHrids[0]`), so those are
    // what the route buys: charging refined copies made the mirror look dearer than it is
    const mirrorCopyHrid = itemDetails.baseItemHrids?.[0] || itemDetails.hrid;
    const mirrorCopy = mirrorCopyHrid ? priceBase(mirrorCopyHrid) : null;
    const basePrice = mirrorCopy?.price || 0;
    // An untradable cape's copy is what the cape setting says, 0 on "nothing": accepted as the tooltip accepts
    // it, while a copy nothing prices still has no quote
    const baseAssumed = Boolean(mirrorCopy?.assumed);
    // A copy that counts as less than it costs makes every mirror route a floor and every saving a ceiling
    const baseFloor = Boolean(mirrorCopy?.partial);
    // The banner and the sweep's mirror line quote the route to the player's target, not +20
    const summaryTo = targetLevel >= 1 && targetLevel <= 20 ? targetLevel : 20;
    const column = mirrorCostColumn(
        costData.map((data) => data.mirrorFootingCost),
        basePrice,
        mirrorPrice,
        summaryTo,
        blessedMirrorChance(params),
        baseAssumed
    );
    if (isPhilosopherMirror) {
        column.levels.forEach((entry, index) => {
            if (entry) {
                costData[index].mirrorCost = entry.mirrorCost;
                costData[index].isMirrorCheaper = entry.isMirrorCheaper;
            }
        });
    }
    const mirrorStartLevel = column.mirrorStartLevel;
    const totalSavings = column.totalSavings;
    const mirrorSummary = {
        priced: (basePrice > 0 || baseAssumed) && mirrorPrice > 0,
        baseFloor,
        // Not always one run from the start level: a protect-from threshold or a success-rate
        // bracket can make the mirror dearer at a level between two where it is cheaper
        cheaperLevels: column.levels.flatMap((entry, index) =>
            entry?.isMirrorCheaper && index + 1 <= column.toLevel ? [index + 1] : []
        ),
        mirrorStartLevel,
        totalSavings,
        // Levels up to the target where protection or a material has no quote: the mirror is not weighed at those
        unpricedLevels: costData.flatMap((data, index) =>
            (data.protectionUnpriced || data.materialUnpriced) && index + 1 <= column.toLevel ? [index + 1] : []
        ),
        targetLevel: column.toLevel,
        savingsLevel: column.savingsLevel,
        isPhilosopherMirror,
    };

    // Add Philosopher's Mirror summary banner (if applicable)
    if (isPhilosopherMirror && mirrorStartLevel !== null) {
        lines.push(
            '<div style="background: linear-gradient(90deg, rgba(255, 215, 0, 0.15), rgba(255, 215, 0, 0.05)); border: 1px solid #FFD700; border-radius: 4px; padding: 8px; margin-bottom: 8px;">'
        );
        lines.push(
            '<div style="color: #FFD700; font-weight: bold; font-size: 0.95em;">💎 Philosopher\'s Mirror Strategy:</div>'
        );
        lines.push(
            `<div style="color: #fff; font-size: 0.85em; margin-top: 4px;">• Use mirrors starting at <strong>+${mirrorStartLevel}</strong></div>`
        );
        lines.push(
            `<div style="color: #88ff88; font-size: 0.85em;">• Total savings to +${column.savingsLevel ?? column.toLevel}: ${baseFloor ? 'at most ' : ''}<strong>${formatLargeNumber(Math.round(totalSavings))}</strong> coins</div>`
        );
        lines.push(
            `<div style="color: #aaa; font-size: 0.75em; margin-top: 4px; font-style: italic;">Rows highlighted in gold show where mirror is cheaper</div>`
        );
        lines.push('</div>');
    }

    // Wide tables scroll sideways inside this wrapper; it has no height limit, so the panel is the only thing
    // that scrolls vertically. (That also means the header row cannot stick to the panel: a sticky header
    // sticks to its nearest scrolling ancestor, and an overflow-x wrapper is one. The expanded view, whose
    // table sits directly in its own scroller, does keep a sticky header.)
    lines.push('<div id="mwi-enhancement-table-scroll" style="overflow-x: auto;">');
    lines.push('<table style="width: 100%; border-collapse: collapse; font-size: 0.85em;">');

    // Get all unique material names
    const allMaterials = new Set();
    costData.forEach((data) => {
        Object.keys(data.breakdown).forEach((mat) => allMaterials.add(mat));
    });
    const materialNames = Array.from(allMaterials);

    // Header row
    lines.push('<tr style="color: #888; border-bottom: 1px solid #444;">');
    lines.push('<th style="text-align: left; padding: 4px;">Level</th>');
    lines.push('<th style="text-align: right; padding: 4px;">Attempts</th>');
    lines.push('<th style="text-align: right; padding: 4px;">Protection</th>');

    // Add material columns
    materialNames.forEach((matName) => {
        lines.push(`<th style="text-align: right; padding: 4px;">${matName}</th>`);
    });

    lines.push('<th style="text-align: right; padding: 4px;">Time</th>');
    lines.push('<th style="text-align: right; padding: 4px;">XP/hr</th>');
    lines.push('<th style="text-align: right; padding: 4px;">Total Cost</th>');

    // Add Mirror Cost column if Philosopher's Mirror is equipped
    if (isPhilosopherMirror) {
        lines.push('<th style="text-align: right; padding: 4px; color: #FFD700;">Mirror Cost</th>');
    }

    lines.push('</tr>');

    costData.forEach((data, index) => {
        const isLastRow = index === costData.length - 1;
        const borderStyle = isLastRow ? '' : 'border-bottom: 1px solid #333;';

        // Highlight row if mirror is cheaper
        let rowStyle = borderStyle;
        if (isPhilosopherMirror && data.isMirrorCheaper) {
            rowStyle += ' background: linear-gradient(90deg, rgba(255, 215, 0, 0.15), rgba(255, 215, 0, 0.05));';
        }

        lines.push(`<tr style="${rowStyle}">`);
        lines.push(`<td style="padding: 6px 4px; color: #fff; font-weight: bold;">+${data.level}</td>`);
        lines.push(
            `<td style="padding: 6px 4px; text-align: right; color: #ccc;">${formatAttempts(data.attempts)}</td>`
        );
        lines.push(
            `<td style="padding: 6px 4px; text-align: right; color: ${data.protection > 0 ? '#ffa500' : '#888'};">${data.protection > 0 ? formatAttempts(data.protection) : '-'}</td>`
        );

        // Add material breakdown columns
        materialNames.forEach((matName) => {
            const matData = data.breakdown[matName];
            if (matData?.unpriced) {
                lines.push(
                    `<td style="padding: 6px 4px; text-align: right; color: #ff8866;" title="No market price for ${matName}; its cost is left out of the total">${formatAttempts(matData.quantity)} × no price</td>`
                );
            } else if (matData && matData.cost > 0) {
                const cost = Math.round(matData.cost).toLocaleString();
                const unitPrice = Math.round(matData.unitPrice).toLocaleString();
                const qty =
                    matData.quantity % 1 === 0
                        ? Math.round(matData.quantity).toLocaleString()
                        : matData.quantity.toLocaleString(undefined, {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                          });
                // Format as: quantity × unit price → total cost
                lines.push(
                    `<td style="padding: 6px 4px; text-align: right; color: #ccc;">${qty} × ${unitPrice} → ${cost}</td>`
                );
            } else {
                lines.push(`<td style="padding: 6px 4px; text-align: right; color: #888;">-</td>`);
            }
        });

        lines.push(`<td style="padding: 6px 4px; text-align: right; color: #ccc;">${timeReadable(data.time)}</td>`);
        lines.push(
            `<td style="padding: 6px 4px; text-align: right; color: ${config.COLOR_XP_RATE};">${data.xpPerHour > 0 ? formatLargeNumber(data.xpPerHour) : '-'}</td>`
        );
        if (data.protectionUnpriced || data.materialUnpriced) {
            const what = data.protectionUnpriced ? 'The protection item has' : 'A material has';
            lines.push(
                `<td style="padding: 6px 4px; text-align: right; color: #ff8866;" title="${what} no market price, so this row has no total. Everything else comes to ${formatLargeNumber(Math.round(data.cost))}">no price</td>`
            );
        } else {
            lines.push(
                `<td style="padding: 6px 4px; text-align: right; color: #ffa500;">${formatLargeNumber(Math.round(data.cost))}</td>`
            );
        }

        // Add Mirror Cost column if Philosopher's Mirror is equipped
        if (isPhilosopherMirror) {
            if (data.mirrorCost === null) {
                // The base item or the mirror has no price to build the route from
                lines.push(
                    `<td style="padding: 6px 4px; text-align: right; color: #666;" title="The base item, the mirror, or an input of the plan has no market price">no quote</td>`
                );
            } else if (data.mirrorCost !== undefined) {
                const floorMark = baseFloor ? '≥ ' : '';
                const floorNote = baseFloor
                    ? ' title="The base copies the mirror uses up count as less than they cost (untradable cape setting or an unpriced input), so this is a floor"'
                    : '';
                const mirrorCostFormatted = floorMark + Math.round(data.mirrorCost).toLocaleString();
                const isCheaper = data.isMirrorCheaper;
                const color = isCheaper ? '#FFD700' : '#888';
                const symbol = isCheaper ? '✨ ' : '';
                lines.push(
                    `<td style="padding: 6px 4px; text-align: right; color: ${color}; font-weight: ${isCheaper ? 'bold' : 'normal'};"${floorNote}>${symbol}${mirrorCostFormatted}</td>`
                );
            } else {
                // Levels 1-2 cannot use mirrors
                lines.push(`<td style="padding: 6px 4px; text-align: right; color: #666;">N/A</td>`);
            }
        }

        lines.push('</tr>');
    });

    lines.push('</table>');
    lines.push('</div>'); // Close scrollable container
    lines.push('</div>'); // Close fold body
    lines.push('</div>'); // Close section

    return { html: lines.join(''), mirrorSummary };
}

/**
 * Get Protect From Level from UI input
 * @param {HTMLElement} panel - Enhancing panel
 * @returns {number} Protect from level (0 = never, 1-20)
 */
export function getProtectFromLevelFromUI(panel) {
    // Found by the panel's structure as well as its English label: a translated client has no
    // "Protect From Level" text to match
    const input = findEnhancingInput(panel, 'protectFrom');
    if (input && input.value) {
        const value = parseInt(input.value, 10);
        if (!Number.isNaN(value)) return Math.max(0, Math.min(ENHANCEMENT_SOLVER_MAX_LEVEL, value));
    }

    return 0; // Default to never protect
}

/**
 * Get Target Level from UI input
 * @param {HTMLElement} panel - Enhancing panel
 * @returns {number|null} Target level 1-20 (the solver's range), or null when the input is absent, empty or above it
 */
export function getTargetLevelFromUI(panel) {
    // Found by the panel's structure as well as its English label: a translated client has no
    // "Target Level" text to match, and the mirror summary then fell back to +20
    const input = findEnhancingInput(panel, 'target');
    if (!input || !input.value) return null;
    const value = parseInt(input.value, 10);
    if (Number.isNaN(value)) return null;
    // Above what the cost solver models: unreadable, so nothing is shown rather than another level's figure
    if (value > ENHANCEMENT_SOLVER_MAX_LEVEL) return null;
    return Math.max(1, value);
}

/**
 * A level the Current Action tab shows as read-only text ("+10", "+2") where the Enhance tab has an
 * input. Read only by the calculator's own redraw: the other input readers act on inputs that tab
 * does not have.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {'target'|'protectFrom'} kind - Which setting
 * @returns {number|null} The level (capped to the solver's range), or null when the tab shows none
 */
function runningPanelLevel(panel, kind) {
    const container = panel.querySelector(
        kind === 'target' ? '[class*="enhancingMaxLevelInputContainer"]' : '[class*="protectionMinLevelInputContainer"]'
    );
    if (!container || container.querySelector('input')) return null;
    const text = container.querySelector('[class*="SkillActionDetail_input"]')?.textContent.trim() ?? '';
    const match = text.match(/^\+?(\d+)$/);
    if (!match) return null;
    const value = parseInt(match[1], 10);
    if (kind === 'target' && value > ENHANCEMENT_SOLVER_MAX_LEVEL) return null;
    return Math.min(ENHANCEMENT_SOLVER_MAX_LEVEL, value);
}

/**
 * Whether the panel's Repeat field reads ∞ — the same "unlimited" shape every other action
 * panel's Repeat field can take, and what makes a queued enhancing row `hasMaxCount: false`.
 * @param {HTMLElement} panel - Enhancing panel element
 * @returns {boolean}
 */
export function isRepeatUnlimitedFromUI(panel) {
    // The Repeat field sits in its own container whatever language the client runs in
    const field = panel.querySelector(
        '[class*="maxActionCountInput"] input[type="number"], [class*="maxActionCountInput"] input[type="text"]'
    );
    if (field) return field.value === '∞';
    const labels = Array.from(panel.querySelectorAll('*')).filter(
        (el) => el.textContent.trim() === 'Repeat' && el.children.length === 0
    );
    if (labels.length === 0) return false;
    const input = labels[0].parentElement?.querySelector('input[type="number"], input[type="text"]');
    return input?.value === '∞';
}

/**
 * The level of the copy the panel shows, off the input tile's level badge. The input tile sits
 * in the item selector and draws a "+N" badge only above +0; the `SkillActionDetail_item` tile
 * is the Outputs one, a level up, and is never the copy being enhanced (test server, 2026-10-04).
 * @param {HTMLElement} panel - Enhancing panel element
 * @returns {number|null} The level, or null when no item is selected
 */
function panelItemLevel(panel) {
    const item = panel.querySelector('[class*="SkillActionDetail_primaryItemSelectorContainer"] [class*="Item_item"]');
    if (!item) return null;
    const badge = item
        .querySelector('[class*="Item_enhancementLevel"]')
        ?.textContent.trim()
        .match(/^\+(\d+)$/);
    return badge ? parseInt(badge[1], 10) : 0;
}

/**
 * The enhancement level the item on the panel is currently at: the queued/running enhance
 * action's own hash when there is one (authoritative — several items can be queued, and this
 * is the one actually running, via `runningAction`), falling back to the input tile's level
 * badge before anything is queued.
 *
 * With `itemHrid`, the running action counts only when it is enhancing that item: a player can
 * be enhancing one item while the Enhance tab prepares another, and the running item's level
 * says nothing about the one on the panel.
 * @param {HTMLElement} panel - Enhancing panel element
 * @param {string|null} [itemHrid] - The item the panel shows; omit to take the running action as is
 * @returns {number|null} Current enhancement level, or null when nothing says otherwise
 */
export function getCurrentEnhancementLevel(panel, itemHrid = null) {
    // The panel's own copy first: the running enhance can be on another copy of the same item
    // (a +7 running while a second +0 is prepared), and its hash cannot say which copy is shown
    if (itemHrid) {
        const shown = panelItemLevel(panel);
        if (shown !== null) return shown;
    }
    let currentLevel = null;

    const currentActions = dataManager.getCurrentActions();
    // The enhance action running now: with several items queued, the first
    // enhance entry in array order can be a queued one, whose item this
    // would then read
    const enhancingAction = runningAction(currentActions, (a) => a.actionHrid === '/actions/enhancing/enhance');
    const runningItem = enhancingAction?.primaryItemHash?.split('::').find((part) => part.startsWith('/items/'));
    if (enhancingAction?.primaryItemHash && (!itemHrid || runningItem === itemHrid)) {
        const parts = enhancingAction.primaryItemHash.split('::');
        const lastPart = parts[parts.length - 1];
        if (lastPart && !lastPart.startsWith('/')) {
            const parsed = parseInt(lastPart, 10);
            if (!isNaN(parsed)) currentLevel = parsed;
        }
    }

    // Fallback: the input tile's own badge, before anything is queued
    if (currentLevel === null) currentLevel = panelItemLevel(panel);

    return currentLevel;
}

/**
 * The materials-bounded time a "Repeat ∞" enhancing run would actually take, shown only when
 * the panel's Repeat field reads ∞ and a Target Level is set. Built from the same
 * `estimateUnlimitedAction` the general and alchemy panels draw their own Repeat ∞ figure
 * from — `calculateEnhancingQueueTime`'s dedicated enhancing path, reached because the
 * synthetic action object here is `hasMaxCount: false` just like theirs — so this panel can
 * never disagree with the one calculator every panel answers from. Enhancing has no
 * "Total profit" line anywhere in this file: an enhanced item is not sold, so nothing here
 * prices the run, only times it.
 *
 * @param {Object} args
 * @param {HTMLElement} args.panel - Enhancing panel element
 * @param {Object} args.itemDetails - The item being enhanced
 * @param {number|null} args.currentLevel - The item's current enhancement level
 * @param {number|null} args.targetLevel - The panel's Target Level, null when unreadable
 * @param {number} args.protectFromLevel - Effective Protect From Level (0 = none)
 * @param {string|null} args.protectionItemHrid - What the protection slot holds
 * @returns {string} HTML, or '' when Repeat is not ∞ or there is no target to estimate against
 */
export function unlimitedRepeatHTML({
    panel,
    itemDetails,
    currentLevel,
    targetLevel,
    protectFromLevel,
    protectionItemHrid,
}) {
    try {
        if (!isRepeatUnlimitedFromUI(panel)) return '';
        // An item is the one thing this cannot do without; a Target Level is not — with none
        // set, the estimate itself is truly infinite and `formatEnhancingUnlimitedText` says so.
        if (!itemDetails?.hrid) return '';

        const timing = estimateUnlimitedAction({
            actionHrid: '/actions/enhancing/enhance',
            itemHrid: itemDetails.hrid,
            enhancementLevel: currentLevel || 0,
            enhancingMaxLevel: targetLevel || 0,
            enhancingProtectionMinLevel: protectFromLevel,
            enhancingProtectionItemHrid: protectionItemHrid,
            enhancingProtectionItemLevel: protectionItemHrid ? getProtectionItemLevelFromUI(panel) : 0,
        });

        const toLabel = targetLevel ? `To +${targetLevel}: ` : '';
        return (
            '<div style="background: rgba(0,0,0,0.2); padding: 8px; border-radius: 4px; margin-bottom: 12px;">' +
            '<div style="color: #9bd; font-weight: bold; font-size: 0.95em;">Repeat ∞</div>' +
            `<div style="color: #ccc; font-size: 0.85em; margin-top: 2px;">${toLabel}${formatEnhancingUnlimitedText(timing)}</div>` +
            '</div>'
        );
    } catch (error) {
        console.error('[EnhancementDisplay] Building the unlimited-repeat estimate failed:', error);
        return '';
    }
}

/**
 * Format enhancement display HTML
 * @param {HTMLElement} panel - Enhancement action panel element (for reading protection slot)
 * @param {Object} params - Auto-detected parameters
 * @param {number} perActionTime - Per-action time in seconds
 * @param {number} baseTime - Base action time in seconds (before speed bonuses)
 * @param {Object} itemDetails - Item being enhanced
 * @param {number} protectFromLevel - Protection level from UI
 * @param {Array} enhancementCosts - Array of {itemHrid, count} for materials
 * @param {string|null} protectionItemHrid - Protection item HRID (cached, avoid repeated DOM queries)
 * @returns {string} HTML string
 */
/**
 * The test server's way up, when the Tester shop is priced in: buy the item
 * at the level the shop sells it and mirror it the rest of the way — a
 * Philosopher's Mirror as protection guarantees the attempt and consumes a
 * copy one level below, so every level is a mirror plus the level beneath.
 * No dice, so no attempt counts: a price per target level, and how many
 * mirrors it takes.
 *
 * @param {Object} itemDetails - The item being enhanced
 * @returns {string} HTML, or '' when the shop is not a price source or does not sell this
 */
export function testerRouteHTML(itemDetails) {
    try {
        if (!testerShopEnabled()) return '';
        const itemHrid = itemDetails?.hrid;
        const at10 = itemHrid ? testerGearPrice(itemHrid, 10) : null;
        if (!at10) return '';

        const rows = [];
        const pinStyle =
            'margin-left:6px; padding:0 5px; font-size:0.8em; border:1px solid #4caf50; border-radius:3px; ' +
            'background:rgba(76,175,80,0.12); color:#8bc34a; cursor:pointer; font-family:inherit;';
        for (let level = Math.max(1, at10.shopLevel); level <= 20; level++) {
            const route = testerGearPrice(itemHrid, level);
            if (!route) continue;
            const how =
                route.route === 'shop'
                    ? '1 shop copy'
                    : `${route.copies.toLocaleString()} shop copies (+${route.shopLevel}) + ` +
                      `${route.mirrors.toLocaleString()} mirror${route.mirrors === 1 ? '' : 's'}`;
            const pin =
                `<button type="button" class="mwi-tester-pin" data-item="${itemHrid}" data-copies="${route.copies}" ` +
                `data-mirrors="${route.mirrors}" data-level="${level}" style="${pinStyle}" ` +
                `title="Pin ${route.copies.toLocaleString()}× this item and ${route.mirrors.toLocaleString()}× mirror into the Tester shop strip, ready for Buy next">Pin</button>`;
            rows.push(
                `<tr><td style="padding:1px 8px 1px 0; color:#ccc;">+${level}</td>` +
                    `<td style="padding:1px 8px 1px 0; color:#ffd700; text-align:right;">${formatLargeNumber(Math.round(route.price))}</td>` +
                    `<td style="padding:1px 0; color:#888;">${how}${pin}</td></tr>`
            );
        }
        const mirrorName = dataManager.getItemDetails?.(MIRROR_HRID)?.name || "Philosopher's Mirror";
        return (
            '<div style="background: rgba(0,0,0,0.2); padding: 8px; border-radius: 4px; margin-bottom: 12px;">' +
            '<div style="color: #9bd; font-weight: bold; margin-bottom: 4px; font-size: 0.95em;">Tester shop route</div>' +
            `<div style="color:#888; font-size:0.8em; margin-bottom:4px;">Buy from the Tester shop at +${at10.shopLevel}, then ${mirrorName} each level (guaranteed, consumes a copy one level below — ${formatLargeNumber(at10.mirrorPrice)} each). Each level up doubles the copies: the bill is what the whole tree consumes. Pin puts it in the Tester strip.</div>` +
            `<table style="font-size:0.85em; border-collapse:collapse;">${rows.join('')}</table></div>`
        );
    } catch (error) {
        console.error('[EnhancementDisplay] Building the tester route failed:', error);
        return '';
    }
}

/**
 * Buy-side price for a material or protection item, the way the rest of the
 * panel's buy-side maths wants it: the profit pricing mode, floored at the
 * shop — the Tester shop included when that pricing is on — then production
 * cost. Coins are coins.
 * @param {string} itemHrid - Item hrid
 * @returns {number} Price in coins, 0 when nothing knows one
 */
/**
 * Why the spread on a protected row is only approximate.
 *
 * The cost distribution is built over the attempt count with one cost per
 * attempt, so protection — which is spent on protected failures, not on every
 * attempt — is folded in as a rate proportional to attempts. That reproduces
 * the expected cost exactly and only approximates the tails.
 */
const SPREAD_APPROX_NOTE =
    'Approximate: protections are modelled as a cost proportional to attempts, ' +
    'which gets the expected cost right but widens or narrows the tails. ' +
    'The &quot;none&quot; row is exact.';

/** The no-protection row: one cost per attempt, so the percentiles are exact. */
const SPREAD_EXACT_NOTE = 'Exact: no protection is used, so every attempt costs the same.';

/**
 * Unit price of one enhancing material, through the shared enhancement input rule: trainee charms
 * and coins first, then the profit resolver (custom price, Iron Cow, the book on the profit mode's
 * side, shop floor, craft cost). Never the vendor price; 0 is unpriced (so is a partial craft cost).
 * @param {string} itemHrid - Material hrid
 * @returns {number} Coins per unit, 0 when nothing prices it
 */
function materialUnitPrice(itemHrid) {
    const priced = priceMaterial(itemHrid);
    // A craft cost that skipped an unpriced input is a partial bill: unpriced here, not a cheap material
    return priced.partial ? 0 : priced.price || 0;
}

/**
 * Unit price of a protection item: the shared guarded profit price, except a copy of the item being
 * enhanced, which is priced as its base is (the crafting-cost choice included), as the tooltip prices it.
 * 0 is unpriced, and so is a craft cost that skipped an unpriced input (a lower bound), as for a material.
 * @param {string} itemHrid - Protection item hrid
 * @param {string} [enhancedHrid] - The item being enhanced
 * @returns {number} Coins per unit
 */
function protectionUnitPrice(itemHrid, enhancedHrid) {
    const priced = enhancedHrid && itemHrid === enhancedHrid ? priceBase(itemHrid) : priceGuarded(itemHrid);
    return priced.partial ? 0 : priced.price || 0;
}

/**
 * Unit price of the protection stack in the slot. The game spends an exact stack (hrid + level), so
 * an enhanced (+N) copy is priced at its own level through the enhanced-copy lookup, and a level
 * with no quote is unpriced (0), never the +0 price. So is a level nobody lists when the mode buys at the
 * ask: a lone bid is not what one costs to buy. A +0 stack is {@link protectionUnitPrice}.
 * @param {string} itemHrid - Protection item hrid
 * @param {string} [enhancedHrid] - The item being enhanced
 * @param {number} [level=0] - The slot stack's enhancement level
 * @returns {number} Coins per unit, 0 when unpriced
 */
function slotProtectionPrice(itemHrid, enhancedHrid, level = 0) {
    if (level > 0) {
        const priced = priceAtLevel(itemHrid, level);
        return priced.bidOnly ? 0 : priced.price || 0;
    }
    return protectionUnitPrice(itemHrid, enhancedHrid);
}

/**
 * What one held copy would sell for, the sell side of the same profit pricing the buy side
 * above uses, after the market tax the sale would pay — a protection item spent from the bag
 * is one not sold, and what is given up is the proceeds, not the quote.
 * @param {string} itemHrid - Item hrid
 * @returns {number} Price in coins, 0 when nothing knows one
 */
function sweepSellPrice(itemHrid, level = 0) {
    try {
        const resolved = resolveItemPrice(itemHrid, {
            context: 'profit',
            side: 'sell',
            ...(level > 0 ? { enhancementLevel: level } : {}),
        });
        // A partial craft cost is a lower bound, not what a copy sells for: unpriced, as the sibling above reads it
        const quote = resolved?.partial ? 0 : resolved?.price || 0;
        return calculatePriceAfterTax(quote);
    } catch {
        return 0;
    }
}

/** The stock path's switch and its keep-N, read together so the sweep and its memo agree */
function protectStockSettings() {
    const enabled = config.getSetting('enhanceSim_protectFromStock') === true;
    const reserve = Math.max(0, Math.floor(Number(config.getSettingValue('enhanceSim_protectStockReserve', 2)) || 0));
    return { enabled, reserve };
}

/**
 * Levels as runs: [5, 7, 8, 9] → "+5, +7–+9".
 * @param {number[]} levels - Ascending levels
 * @returns {string} The runs
 */
function levelRanges(levels) {
    const runs = [];
    for (const level of levels) {
        const last = runs[runs.length - 1];
        if (last && level === last[1] + 1) last[1] = level;
        else runs.push([level, level]);
    }
    return runs.map(([from, to]) => (from === to ? `+${from}` : `+${from}–+${to}`)).join(', ');
}

/**
 * The Philosopher's Mirror line set beside the protect-from plans. Quoted to the panel's target
 * level, and left out entirely when mirrors are not cheaper at any level up to it.
 * @param {{priced: boolean, cheaperLevels?: number[], mirrorStartLevel: number|null,
 *   totalSavings: number, targetLevel?: number, savingsLevel?: number|null}|null} summary - The
 *   saving is quoted at `savingsLevel`, the highest mirror-cheaper level up to the target
 * @param {function(number): string} coins - Coin formatter
 * @returns {string} HTML; '' without a summary, or when no level up to the target is mirror-cheaper
 */
export function mirrorSummaryLine(summary, coins) {
    if (!summary) return '';
    const toLevel = summary.savingsLevel || summary.targetLevel || 20;
    let text;
    if (!summary.priced) {
        text = "Philosopher's Mirror: no quote — the base item or the mirror has no market price.";
    } else if (summary.mirrorStartLevel === null) {
        // Nothing found cheaper is only a finding when every level was weighed
        if (!(summary.unpricedLevels || []).length) return '';
        text = `Philosopher's Mirror: no quote — protection or a material has no market price at ${levelRanges(summary.unpricedLevels)}, so it cannot be weighed there.`;
    } else {
        const levels = summary.cheaperLevels || [];
        const contiguous = levels.length > 0 && levels.every((level, i) => level === levels[0] + i);
        const where =
            contiguous || levels.length === 0
                ? `use mirrors starting at <strong>+${summary.mirrorStartLevel}</strong>`
                : `mirrors are cheaper at <strong>${levelRanges(levels)}</strong>`;
        text = `Philosopher's Mirror: ${where} — saves ${summary.baseFloor ? 'at most ' : ''}<strong>${coins(summary.totalSavings)}</strong> to +${toLevel}.`;
    }
    return (
        '<div class="mwi-protsweep-mirror" style="color:#FFD700; font-size:0.8em; margin-top:2px;" ' +
        'title="Against the Costs by Enhancement Level table\'s Total Cost column, at your current protect-from setting">' +
        `💎 ${text}</div>`
    );
}

/**
 * The protection item the player chose to price the sweep with, per enhanced item, for the
 * session. Absent means auto (the slot plus the cheapest alternative). Only the sweep and its
 * picker read it; the game's protection slot is never touched.
 * @type {Map<string, string>}
 */
const protectPicks = new Map();

/**
 * The protect-from sweep: every protect-from level from 2 to the panel's
 * target, plus no protection, each priced with the protection item in the slot
 * and with the cheapest other item that would work — so the protect-from box
 * can be filled in from the table rather than by feel. Collapsed by default;
 * the toggle keeps its state across the panel's re-renders like the stat
 * breakdowns above it.
 *
 * With the stock setting on, every protection item held beyond the keep-N
 * reserve gets a column too, and each row spends those spare copies first at
 * their sell price before buying the rest. The Philosopher's Mirror route sits
 * on one line beside the toggle, whatever the slot holds.
 *
 * @param {Object} args - Inputs, all already read off the panel by the caller
 * @param {Object} args.params - Enhancing parameters (getEnhancingParams)
 * @param {Object} args.itemDetails - The item being enhanced
 * @param {number|null} args.targetLevel - The panel's Target Level, null when unreadable
 * @param {number} args.protectFromLevel - The panel's Protect From Level (0 = none)
 * @param {Array} args.enhancementCosts - Per-attempt materials {itemHrid, count}
 * @param {string|null} args.protectionItemHrid - What the protection slot holds
 * @param {number} [args.protectionItemLevel=0] - The slot stack's enhancement level; an enhanced copy is priced at it
 * @param {number} args.perActionTime - Seconds per attempt from the buff maps
 * @param {number|null} [args.currentLevel] - The item's current enhancement level, null when unknown
 * @param {Object|null} [args.mirrorSummary] - The Philosopher's Mirror route from the costs table
 * @param {string|null} [args.pickedHrid] - Protection item to price instead of the cheapest alternative;
 *   defaults to the session's choice for this item
 * @returns {string} HTML, or '' when there is nothing to sweep
 */
export function protectSweepHTML({
    params,
    itemDetails,
    targetLevel,
    protectFromLevel,
    enhancementCosts,
    protectionItemHrid,
    protectionItemLevel = 0,
    perActionTime,
    currentLevel = null,
    mirrorSummary = null,
    pickedHrid = undefined,
}) {
    try {
        if (!itemDetails?.hrid || !targetLevel || targetLevel < 1) return '';

        const nameOf = (hrid) => dataManager.getItemDetails?.(hrid)?.name || null;
        const stockSettings = protectStockSettings();
        // The copy on the bench is the one being enhanced: it sits in the bag beside any spares at
        // its own level and is counted with them, but it cannot protect itself. Unknown level counts
        // as +0, the cautious reading — it can only hide one spare, never invent one
        const benchLevel = currentLevel > 0 ? currentLevel : 0;
        // Each option names its own level (the slot's stack at the slot's level, every other copy at +0); a
        // call without one is the slot item at the slot's level, as before
        const levelFor = (hrid, level) =>
            level === undefined ? (hrid === protectionItemHrid ? protectionItemLevel || 0 : 0) : level;
        const holdingsOf = (hrid, optionLevel) => {
            // Copies a crafting or goal plan has claimed are not spare
            const level = levelFor(hrid, optionLevel);
            // A goal enhancing this same item reserved them for this very run
            const held = effectiveInventory(hrid, level, { enhancing: itemDetails.hrid });
            return hrid === itemDetails.hrid && level === benchLevel ? Math.max(0, held - 1) : held;
        };
        const sweepSellOf = (hrid, optionLevel) => {
            const level = levelFor(hrid, optionLevel);
            return level > 0 ? sweepSellPrice(hrid, level) : sweepSellPrice(hrid);
        };
        // The slot's own stack at its own level; every other candidate, the slot item's +0 copy included, is +0
        const sweepPriceOf = (hrid, optionLevel) =>
            hrid === protectionItemHrid && levelFor(hrid, optionLevel) === (protectionItemLevel || 0)
                ? slotProtectionPrice(hrid, itemDetails.hrid, protectionItemLevel)
                : protectionUnitPrice(hrid, itemDetails.hrid);
        // The picker lists what a pick prices: every candidate at +0, the slot item included (with a +N stack in
        // the slot, picking that item means its +0 copy)
        const candidates = protectionCandidates({
            itemHrid: itemDetails.hrid,
            itemDetails,
            priceOf: (hrid) => sweepPriceOf(hrid, 0),
            nameOf,
        });
        // A pick equal to the slot's +0 item is ignored by the sweep and drawn as Auto, so drop it: left
        // stored, it would turn active when the slot later changes, under a select still showing Auto. With a
        // +N stack in the slot the same item is a pick of its +0 copy, which the sweep prices, so it stays
        if (
            pickedHrid === undefined &&
            !(protectionItemLevel > 0) &&
            protectPicks.get(itemDetails.hrid) === protectionItemHrid
        ) {
            protectPicks.delete(itemDetails.hrid);
        }
        const chosen = pickedHrid === undefined ? protectPicks.get(itemDetails.hrid) || null : pickedHrid;
        const { options, selectedIsMirror } = chooseProtectionOptions({
            itemHrid: itemDetails.hrid,
            itemDetails,
            selectedHrid: protectionItemHrid,
            pickedHrid: chosen,
            priceOf: sweepPriceOf,
            nameOf,
            ...(stockSettings.enabled ? { holdingsOf, reserve: stockSettings.reserve, sellPriceOf: sweepSellOf } : {}),
            selectedLevel: protectionItemLevel || 0,
        });
        const keyOfOption = (entry) => entry?.optionKey || entry?.itemHrid || null;
        const optionOf = new Map(options.map((option) => [keyOfOption(option), option]));

        let materialCostPerAttempt = 0;
        let materialsUnpriced = false;
        for (const cost of enhancementCosts || []) {
            // The same shared rule as the table above, so the sweep and the table read one number
            const price = materialUnitPrice(cost.itemHrid);
            if (price > 0) materialCostPerAttempt += (cost.count || 0) * price;
            else materialsUnpriced = true;
        }

        // The XP formula keys on the item's own level - the same reading calculateSuccessXP
        // takes. Falling back to a level *requirement* answered with whatever skill the item
        // happens to gate on, which is a different number and made the panel and the tooltip
        // quote different XP for one item.
        const xpBaseLevel = itemDetails.itemLevel || 0;
        const sweep = sweepProtectFromMemo({
            chain: {
                enhancingLevel: params.enhancingLevel,
                toolBonus: params.toolBonus,
                speedBonus: params.speedBonus,
                itemLevel: itemDetails.itemLevel || 1,
                blessedTea: Boolean(params.teas?.blessed),
                guzzlingBonus: params.guzzlingBonus,
                // Same live double-jump chance the costs table runs on
                blessedTeaBonus: params.blessedTeaBonus,
                // The sweep prices real protection items only (never a Philosopher's Mirror), so Conservation applies
                conservation: protectionKeepChance(params.conservation, null),
            },
            targetLevel,
            materialCostPerAttempt,
            protectionOptions: options,
            perActionTime,
            xpBaseLevel,
            wisdomDecimal: (params.experienceBonus || 0) / 100,
            epiphany: params.epiphany || 0,
        });

        const selectedHrid = options.find((option) => option.selected)?.itemHrid || null;
        const selectedKey = keyOfOption(options.find((option) => option.selected));
        const pickedOption = options.find((option) => option.role === 'picked') || null;
        const currentProtect = protectFromLevel >= 2 ? protectFromLevel : 0;
        const isCurrentRow = (row) =>
            row.protectFrom === currentProtect && (currentProtect === 0 || keyOfOption(row) === selectedKey);

        const coins = (value) => formatLargeNumber(Math.round(value));
        const cell = (text, color = '#ccc', extra = '') =>
            `<td style="padding:2px 8px 2px 0; text-align:right; color:${color}; white-space:nowrap; ${extra}">${text}</td>`;

        const rows = [];
        let lastItem;
        sweep.rows.forEach((row, index) => {
            if (keyOfOption(row) !== lastItem && row.itemHrid) {
                const option = optionOf.get(keyOfOption(row));
                let label = 'cheapest alternative';
                if (row.selected) label = 'in the slot';
                else if (option?.role === 'held') label = 'held';
                else if (option?.role === 'picked') label = 'your pick';
                let priceNote = row.protectionPrice > 0 ? `@${coins(row.protectionPrice)}` : 'no price';
                if (option?.stock > 0) {
                    const buyNote =
                        row.protectionPrice > 0
                            ? `, then @${coins(row.protectionPrice)}`
                            : ' (no buy quote; stock covers expected uses)';
                    priceNote = `${option.held.toLocaleString()} held, ${option.stock.toLocaleString()} spare @${coins(option.stockPrice)}${buyNote}`;
                }
                rows.push(
                    `<tr><td colspan="9" style="padding:6px 0 2px; color:#9bd; font-weight:bold;">${row.name}${option?.level > 0 ? ` +${option.level}` : ''} ` +
                        `<span style="color:#888; font-weight:normal;">(${label}, ${priceNote})</span></td></tr>`
                );
            }
            lastItem = keyOfOption(row);

            const cheapest = index === sweep.cheapestIndex;
            const bestXp = index === sweep.bestGoldPerXpIndex;
            const current = isCurrentRow(row);
            const marks = [];
            const tag = (text, title, color) =>
                `<span class="mwi-protsweep-tag" title="${title}" style="color:${color};">${text}</span>`;
            if (cheapest) marks.push(tag('cheapest', 'Lowest expected cost to reach the target', '#88ff88'));
            if (bestXp) marks.push(tag('best gold/XP', 'Fewest coins per XP gained', config.COLOR_XP_RATE));
            if (current) marks.push(tag('your setting', 'What Protect From Level is set to now', '#ffa500'));
            let rowStyle = 'border-bottom:1px solid #333;';
            if (cheapest) rowStyle += ' background:rgba(136,255,136,0.08);';
            else if (bestXp) rowStyle += ' background:rgba(255,215,0,0.06);';
            if (current) rowStyle += ' outline:1px solid rgba(255,165,0,0.6);';

            const level = row.protectFrom === 0 ? 'none' : `+${row.protectFrom}`;
            const stockTitle =
                row.protectionPrice > 0
                    ? `${formatAttempts(row.protections)} expected: spare copies @${coins(row.stockPrice)} first, the rest bought @${coins(row.protectionPrice)}`
                    : `${formatAttempts(row.protections)} expected: valued spare copies cover expected uses; no buy quote is needed`;
            rows.push(
                `<tr class="mwi-protsweep-row" data-protect-from="${row.protectFrom}" data-item="${row.itemHrid || ''}" ` +
                    `style="${rowStyle}">` +
                    `<td style="padding:2px 8px 2px 0; color:#fff; font-weight:bold; white-space:nowrap;">${level}</td>` +
                    cell(
                        coins(row.expectedCost),
                        cheapest ? '#88ff88' : '#ffd700',
                        cheapest ? 'font-weight:bold;' : ''
                    ) +
                    `<td style="padding:2px 8px 2px 0; text-align:right; color:#999; white-space:nowrap;" ` +
                    `title="${row.spreadApprox ? SPREAD_APPROX_NOTE : SPREAD_EXACT_NOTE}">` +
                    `${coins(row.p10)} – ${coins(row.p90)}${row.spreadApprox ? ' ≈' : ''}</td>` +
                    cell(formatAttempts(row.attempts)) +
                    (row.protectionsFromStock > 0
                        ? `<td class="mwi-protsweep-stock" style="padding:2px 8px 2px 0; text-align:right; color:#ffa500; white-space:nowrap;" ` +
                          `title="${stockTitle}` +
                          `${row.stockSplitApprox ? '. Approximate: split on the expected count, which overstates what the stock covers' : ''}">` +
                          `${formatAttempts(row.protectionsFromStock)} from stock + ${formatAttempts(row.protectionsToBuy)} to buy${row.stockSplitApprox ? ' ≈' : ''}</td>`
                        : cell(
                              row.protections > 0 ? formatAttempts(row.protections) : '-',
                              row.protections > 0 ? '#ffa500' : '#888'
                          )) +
                    cell(timeReadable(row.time)) +
                    cell(row.xp > 0 ? formatLargeNumber(Math.round(row.xp)) : '-', config.COLOR_XP_RATE) +
                    cell(
                        row.goldPerXp !== null ? row.goldPerXp.toFixed(2) : '-',
                        bestXp ? config.COLOR_XP_RATE : '#ccc',
                        bestXp ? 'font-weight:bold;' : ''
                    ) +
                    `<td class="mwi-protsweep-note" style="padding:2px 0; font-size:0.85em; white-space:nowrap;">${marks.join(' · ')}</td></tr>`
            );
        });

        const th = (text, align = 'right', title = '') =>
            `<th style="text-align:${align}; padding:2px 8px 2px 0; color:#888; font-weight:normal;"` +
            `${title ? ` title="${title}"` : ''}>${text}</th>`;
        const notes = [];
        if (selectedIsMirror) {
            notes.push(
                "The slot holds a Philosopher's Mirror, which guarantees the attempt rather than softening the fall — the sweep prices " +
                    (pickedOption
                        ? `${pickedOption.name}, your pick, instead.`
                        : 'the cheapest protect-from item instead.')
            );
        } else if (!selectedHrid && !pickedOption) {
            notes.push('Nothing in the protection slot — priced with the cheapest item that would work.');
        }
        // Spare copies cover only the rows whose expected use fits in them: any row that would
        // still have to buy one is left out, so the warning stands whenever copies run short
        if (pickedOption?.buyPriceUnknown) {
            const covered = pickedOption.stock > 0 ? ` beyond your ${pickedOption.stock.toLocaleString()} spare` : '';
            notes.push(
                `${pickedOption.name} has no market price, so rows that would need to buy it${covered} are left out; pick another item.`
            );
        }
        if (stockSettings.enabled) {
            notes.push(
                'Protection items you hold are used first, valued at their sell price; the rest are bought. ' +
                    `${stockSettings.reserve.toLocaleString()} spare copies of the item itself are kept back.`
            );
        }
        if (materialsUnpriced) notes.push('Some materials have no price; costs are understated.');
        if (testerShopEnabled()) notes.push('Tester shop prices floor the materials and protection.');
        notes.push(
            'p10–p90 is the spread a run can land in — exact on the "none" row and approximate (≈) wherever ' +
                'protection is used. From +0.'
        );

        const pickerHTML =
            '<div style="margin:4px 0; font-size:0.85em; color:#aaa;">' +
            `<label>Price with <select class="mwi-protsweep-pick" data-item="${itemDetails.hrid}" ` +
            'style="background:#222; color:#ccc; border:1px solid #555; border-radius:3px; font-size:1em;">' +
            `<option value=""${pickedOption ? '' : ' selected'}>Auto (slot + cheapest)</option>` +
            candidates
                .map(
                    (candidate) =>
                        `<option value="${candidate.itemHrid}"${pickedOption?.itemHrid === candidate.itemHrid ? ' selected' : ''}>` +
                        `${candidate.name} — ${candidate.priced ? coins(candidate.price) : 'no price'}</option>`
                )
                .join('') +
            '</select></label></div>';

        return (
            '<div style="background: rgba(0,0,0,0.2); padding: 8px; border-radius: 4px; margin-bottom: 12px;">' +
            '<div class="mwi-enh-toggle" data-target="mwi-enh-protsweep" style="color: #9bd; font-weight: bold; font-size: 0.95em; cursor: pointer;">' +
            `Protect-from sweep to +${targetLevel} <span class="mwi-enh-arrow" style="color: ${GAME_COLORS.textDim}; font-size: 0.8em;">▸</span></div>` +
            mirrorSummaryLine(mirrorSummary, coins) +
            '<div id="mwi-enh-protsweep" style="display: none;">' +
            pickerHTML +
            `<div style="color:#888; font-size:0.8em; margin:4px 0;">${notes.join(' ')}</div>` +
            '<div style="overflow-x:auto;"><table id="mwi-protsweep-table" style="font-size:0.85em; border-collapse:collapse; width:100%;">' +
            `<tr style="border-bottom:1px solid #444;">${th('Protect from', 'left')}${th('Expected cost')}${th('p10 – p90 (approx.)', 'right', SPREAD_APPROX_NOTE)}${th('Attempts')}${th('Protections')}${th('Time')}${th('XP')}${th('Gold/XP')}${th('Note', 'left')}</tr>` +
            `${rows.join('')}</table></div></div></div>`
        );
    } catch (error) {
        console.error('[EnhancementDisplay] Building the protect-from sweep failed:', error);
        return '';
    }
}

function formatEnhancementDisplay(
    panel,
    params,
    perActionTime,
    baseTime,
    itemDetails,
    protectFromLevel,
    enhancementCosts,
    protectionItemHrid,
    speedBreakdown
) {
    const lines = [];

    // Header
    lines.push(
        '<div style="margin-top: 15px; padding: 12px; background: rgba(0,0,0,0.3); border-radius: 4px; font-size: 0.9em;">'
    );
    const isAutoDetect = config.getSettingValue('enhanceSim_autoDetect', false);
    lines.push(
        '<div style="display: flex; align-items: center; gap: 8px; margin-bottom: 10px;">' +
            `<button id="mwi-enhance-mode-toggle" style="font-size: 0.7em; padding: 2px 7px; border-radius: 3px; border: 1px solid #888; background: rgba(0,0,0,0.3); color: #ccc; cursor: pointer;" title="Toggle between Auto-Detect and Manual modes">${isAutoDetect ? '🔍 Auto' : '✏️ Manual'}</button>` +
            '<span style="color: #ffa500; font-weight: bold; font-size: 1.1em;">⚙️ ENHANCEMENT CALCULATOR</span>' +
            '</div>'
    );

    // Item info
    lines.push(
        `<div style="color: #ddd; margin-bottom: 12px; font-weight: bold;">${itemDetails.name} <span style="color: #888;">(Item Level ${itemDetails.itemLevel})</span></div>`
    );

    // Current stats section
    lines.push('<div style="background: rgba(0,0,0,0.2); padding: 8px; border-radius: 4px; margin-bottom: 12px;">');
    lines.push(`<div style="margin-bottom: 6px;">${foldTitle('stats', 'Your Enhancing Stats:')}</div>`);
    lines.push('<div data-enh-fold-body="stats">');

    // Two column layout for stats
    lines.push('<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px; font-size: 0.85em;">');

    // Left column
    lines.push('<div>');
    lines.push(
        `<div style="color: #ccc;"><span style="color: #888;">Level:</span> ${Math.round(params.enhancingLevel - params.detectedTeaBonus)}${params.detectedTeaBonus > 0 ? ` <span style="color: #88ff88;">(+${params.detectedTeaBonus.toFixed(1)} tea)</span>` : ''}</div>`
    );
    lines.push(
        `<div style="color: #ccc;"><span style="color: #888;">House:</span> Observatory Lvl ${params.houseLevel}</div>`
    );

    // Display each equipment slot
    if (params.toolSlot) {
        lines.push(
            `<div style="color: #ccc;"><span style="color: #888;">Tool:</span> ${params.toolSlot.name}${params.toolSlot.enhancementLevel > 0 ? ` +${params.toolSlot.enhancementLevel}` : ''}</div>`
        );
    }
    if (params.bodySlot) {
        lines.push(
            `<div style="color: #ccc;"><span style="color: #888;">Body:</span> ${params.bodySlot.name}${params.bodySlot.enhancementLevel > 0 ? ` +${params.bodySlot.enhancementLevel}` : ''}</div>`
        );
    }
    if (params.legsSlot) {
        lines.push(
            `<div style="color: #ccc;"><span style="color: #888;">Legs:</span> ${params.legsSlot.name}${params.legsSlot.enhancementLevel > 0 ? ` +${params.legsSlot.enhancementLevel}` : ''}</div>`
        );
    }
    if (params.handsSlot) {
        lines.push(
            `<div style="color: #ccc;"><span style="color: #888;">Hands:</span> ${params.handsSlot.name}${params.handsSlot.enhancementLevel > 0 ? ` +${params.handsSlot.enhancementLevel}` : ''}</div>`
        );
    }
    lines.push('</div>');

    // Right column
    lines.push('<div>');

    // Calculate total success (includes level advantage if applicable)
    let totalSuccess = params.toolBonus;
    let successLevelAdvantage = 0;
    if (params.enhancingLevel > itemDetails.itemLevel) {
        // For DISPLAY breakdown: show level advantage WITHOUT house (house shown separately)
        // Calculator correctly uses (enhancing + house - item), but we split for display
        successLevelAdvantage = (params.enhancingLevel - itemDetails.itemLevel) * 0.05;
        totalSuccess += successLevelAdvantage;
    }

    if (totalSuccess > 0) {
        lines.push(
            `<div class="mwi-enh-toggle" data-target="mwi-enh-success" style="color: #88ff88; cursor: pointer;"><span style="color: #888;">Success:</span> +${totalSuccess.toFixed(2)}% <span class="mwi-enh-arrow" style="color: ${GAME_COLORS.textDim}; font-size: 0.8em;">▸</span></div>`
        );
        lines.push('<div id="mwi-enh-success" style="display: none;">');

        // Show base rate and final rate for current enhancement level
        const currentLevel = getCurrentEnhancementLevel(panel, itemDetails.hrid);

        if (currentLevel !== null && currentLevel >= 0 && currentLevel < BASE_SUCCESS_RATES.length) {
            const baseRate = BASE_SUCCESS_RATES[currentLevel];
            // The multiplier the chain in this very panel runs on, not a second one built from
            // the bonus rows above. `1 + bonuses / 100` has no term for enhancing below the
            // item's level, where the real multiplier takes a deficit penalty — so an
            // under-levelled enhancer was shown a success rate well above the one the attempt
            // and cost columns beside it were computed from.
            const successMultiplier = calculateSuccessMultiplier({
                enhancingLevel: params.enhancingLevel,
                toolBonus: params.toolBonus,
                itemLevel: itemDetails.itemLevel,
            });
            const finalRate = Math.min(100, baseRate * successMultiplier);
            lines.push(
                `<div style="color: #88ff88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">+${currentLevel} → +${currentLevel + 1}:</span> ${baseRate}% → ${finalRate.toFixed(2)}%</div>`
            );
        }

        // Show breakdown: equipment + house + level advantage
        const equipmentSuccess = params.equipmentSuccessBonus || 0;
        const houseSuccess = params.houseSuccessBonus || 0;

        if (equipmentSuccess > 0) {
            lines.push(
                `<div style="color: #88ff88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Equipment:</span> +${equipmentSuccess.toFixed(2)}%</div>`
            );
            const successSlots = (params.slotBreakdown || []).filter((s) => s.success > 0);
            for (const slot of successSlots) {
                const label = slot.enhancementLevel > 0 ? `${slot.name} +${slot.enhancementLevel}` : slot.name;
                lines.push(
                    `<div style="color: #88ff88; font-size: 0.75em; padding-left: 20px;"><span style="color: ${GAME_COLORS.textDim};">└</span> ${label}: +${slot.success.toFixed(2)}%</div>`
                );
            }
        }
        if (houseSuccess > 0) {
            lines.push(
                `<div style="color: #88ff88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">House (Observatory):</span> +${houseSuccess.toFixed(2)}%</div>`
            );
        }
        const achievementSuccess = params.achievementSuccessBonus || 0;
        if (achievementSuccess > 0) {
            lines.push(
                `<div style="color: #88ff88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Achievement:</span> +${achievementSuccess.toFixed(2)}%</div>`
            );
        }
        if (successLevelAdvantage > 0) {
            lines.push(
                `<div style="color: #88ff88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Level advantage:</span> +${successLevelAdvantage.toFixed(2)}%</div>`
            );
        }
        lines.push('</div>');
    }

    // Speed display from game's buff maps (authoritative source)
    const totalSpeed = speedBreakdown.total * 100; // Convert decimal to percentage

    if (totalSpeed > 0) {
        lines.push(
            `<div class="mwi-enh-toggle" data-target="mwi-enh-speed" style="color: #88ccff; cursor: pointer;"><span style="color: #888;">Speed:</span> +${totalSpeed.toFixed(1)}% <span class="mwi-enh-arrow" style="color: ${GAME_COLORS.textDim}; font-size: 0.8em;">▸</span></div>`
        );
        lines.push('<div id="mwi-enh-speed" style="display: none;">');

        // Show breakdown from buff maps (each value is decimal, convert to %)
        if (speedBreakdown.equipment > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Equipment:</span> +${(speedBreakdown.equipment * 100).toFixed(1)}%</div>`
            );
            const speedSlots = (params.slotBreakdown || []).filter((s) => s.speed > 0);
            for (const slot of speedSlots) {
                const label = slot.enhancementLevel > 0 ? `${slot.name} +${slot.enhancementLevel}` : slot.name;
                lines.push(
                    `<div style="color: #aaddff; font-size: 0.75em; padding-left: 20px;"><span style="color: ${GAME_COLORS.textDim};">└</span> ${label}: +${slot.speed.toFixed(1)}%</div>`
                );
            }
        }
        if (speedBreakdown.house > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">House (Observatory):</span> +${(speedBreakdown.house * 100).toFixed(1)}%</div>`
            );
        }
        if (speedBreakdown.community > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Community:</span> +${(speedBreakdown.community * 100).toFixed(1)}%</div>`
            );
        }
        if (speedBreakdown.consumable > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Tea:</span> +${(speedBreakdown.consumable * 100).toFixed(1)}%</div>`
            );
        }
        if (speedBreakdown.other > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">MooPass / guild / achievement:</span> +${(speedBreakdown.other * 100).toFixed(1)}%</div>`
            );
        }
        if (speedBreakdown.personal > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Labyrinth:</span> +${(speedBreakdown.personal * 100).toFixed(1)}%</div>`
            );
        }
        if (speedBreakdown.levelAdvantage > 0) {
            lines.push(
                `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Level advantage:</span> +${(speedBreakdown.levelAdvantage * 100).toFixed(1)}%</div>`
            );
        }
        lines.push('</div>');
    } else {
        lines.push(`<div style="color: #88ccff;"><span style="color: #888;">Speed:</span> +0.0%</div>`);
    }

    // Base → effective action time
    lines.push(
        `<div style="color: #aaddff; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Base:</span> ${baseTime.toFixed(2)}s → ${perActionTime.toFixed(2)}s</div>`
    );

    if (params.teas.blessed) {
        const blessedText = (params.blessedTeaBonus * params.guzzlingBonus * 100).toFixed(2);
        lines.push(
            `<div class="mwi-enh-toggle" data-target="mwi-enh-blessed" style="color: #ffdd88; cursor: pointer;"><span style="color: #888;">Blessed:</span> +${blessedText}% <span class="mwi-enh-arrow" style="color: ${GAME_COLORS.textDim}; font-size: 0.8em;">▸</span></div>`
        );
        lines.push('<div id="mwi-enh-blessed" style="display: none;">');
        lines.push(
            `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Blessed Tea:</span> ${blessedText}% chance to skip a level</div>`
        );
        lines.push('</div>');
    }
    if (params.rareFindBonus > 0) {
        lines.push(
            `<div class="mwi-enh-toggle" data-target="mwi-enh-rarefind" style="color: #ffaa55; cursor: pointer;"><span style="color: #888;">Rare Find:</span> +${params.rareFindBonus.toFixed(1)}% <span class="mwi-enh-arrow" style="color: ${GAME_COLORS.textDim}; font-size: 0.8em;">▸</span></div>`
        );
        lines.push('<div id="mwi-enh-rarefind" style="display: none;">');

        // Show breakdown
        const achievementRareFind = params.achievementRareFindBonus || 0;
        const otherRareFind = params.otherRareFindBonus || 0;
        const equipmentRareFind = Math.max(
            0,
            params.rareFindBonus - (params.houseRareFindBonus || 0) - achievementRareFind - otherRareFind
        );
        if (equipmentRareFind > 0) {
            lines.push(
                `<div style="color: #ffaa55; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Equipment:</span> +${equipmentRareFind.toFixed(1)}%</div>`
            );
            const rfSlots = (params.slotBreakdown || []).filter((s) => s.rareFind > 0);
            for (const slot of rfSlots) {
                const label = slot.enhancementLevel > 0 ? `${slot.name} +${slot.enhancementLevel}` : slot.name;
                lines.push(
                    `<div style="color: #ffaa55; font-size: 0.75em; padding-left: 20px;"><span style="color: ${GAME_COLORS.textDim};">└</span> ${label}: +${slot.rareFind.toFixed(1)}%</div>`
                );
            }
        }
        if (params.houseRareFindBonus > 0) {
            lines.push(
                `<div style="color: #ffaa55; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">House Rooms:</span> +${params.houseRareFindBonus.toFixed(1)}%</div>`
            );
        }
        if (achievementRareFind > 0) {
            lines.push(
                `<div style="color: #ffaa55; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Achievement:</span> +${achievementRareFind.toFixed(1)}%</div>`
            );
        }
        if (otherRareFind > 0) {
            lines.push(
                `<div style="color: #ffaa55; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">MooPass, Guild and Seal:</span> +${otherRareFind.toFixed(1)}%</div>`
            );
        }
        lines.push('</div>');
    }
    if (params.experienceBonus > 0) {
        lines.push(
            `<div class="mwi-enh-toggle" data-target="mwi-enh-experience" style="color: #ffdd88; cursor: pointer;"><span style="color: #888;">Experience:</span> +${params.experienceBonus.toFixed(1)}% <span class="mwi-enh-arrow" style="color: ${GAME_COLORS.textDim}; font-size: 0.8em;">▸</span></div>`
        );
        lines.push('<div id="mwi-enh-experience" style="display: none;">');

        // Show breakdown: equipment + house wisdom + tea wisdom + community wisdom + achievement wisdom
        const teaWisdom = params.teaWisdomBonus || 0;
        const houseWisdom = params.houseWisdomBonus || 0;
        const communityWisdom = params.communityWisdomBonus || 0;
        const achievementWisdom = params.achievementWisdomBonus || 0;
        const otherWisdom = params.otherWisdomBonus || 0;
        // Wisdom and the skill's own experience multiply, so the header total is not their sum;
        // the equipment line then counts Wisdom items only and the skill's experience gets a line of its own
        const multiplies = multipliesActionExperience('/action_types/enhancing');
        const skillExperience = multiplies ? params.skillExperienceBonus || 0 : 0;
        const equipmentExperience = multiplies
            ? Math.max(
                  0,
                  (params.wisdomExperienceBonus ?? 0) -
                      houseWisdom -
                      teaWisdom -
                      communityWisdom -
                      achievementWisdom -
                      otherWisdom
              )
            : Math.max(
                  0,
                  params.experienceBonus - houseWisdom - teaWisdom - communityWisdom - achievementWisdom - otherWisdom
              );
        const slotExperience = (slot) => (multiplies ? slot.experience - (slot.skillExperience || 0) : slot.experience);

        if (multiplies) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Wisdom x${(1 + (params.wisdomExperienceBonus || 0) / 100).toFixed(3)} · Action Experience x${(1 + skillExperience / 100).toFixed(3)} (they multiply)</span></div>`
            );
        }
        if (equipmentExperience > 0) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Equipment:</span> +${equipmentExperience.toFixed(1)}%</div>`
            );
            const expSlots = (params.slotBreakdown || []).filter((s) => slotExperience(s) > 0);
            for (const slot of expSlots) {
                const label = slot.enhancementLevel > 0 ? `${slot.name} +${slot.enhancementLevel}` : slot.name;
                lines.push(
                    `<div style="color: #ffdd88; font-size: 0.75em; padding-left: 20px;"><span style="color: ${GAME_COLORS.textDim};">└</span> ${label}: +${slotExperience(slot).toFixed(1)}%</div>`
                );
            }
        }
        if (skillExperience > 0) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Action Experience (enhancing):</span> +${skillExperience.toFixed(1)}%</div>`
            );
            for (const slot of (params.slotBreakdown || []).filter((s) => s.skillExperience > 0)) {
                const label = slot.enhancementLevel > 0 ? `${slot.name} +${slot.enhancementLevel}` : slot.name;
                lines.push(
                    `<div style="color: #ffdd88; font-size: 0.75em; padding-left: 20px;"><span style="color: ${GAME_COLORS.textDim};">└</span> ${label}: +${slot.skillExperience.toFixed(1)}%</div>`
                );
            }
        }
        if (houseWisdom > 0) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">House Rooms (Wisdom):</span> +${houseWisdom.toFixed(1)}%</div>`
            );
        }
        if (communityWisdom > 0) {
            const wisdomLevel = params.communityWisdomLevel || 0;
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Community (Wisdom T${wisdomLevel}):</span> +${communityWisdom.toFixed(1)}%</div>`
            );
        }
        if (teaWisdom > 0) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Wisdom Tea:</span> +${teaWisdom.toFixed(1)}%</div>`
            );
        }
        if (achievementWisdom > 0) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">Achievement:</span> +${achievementWisdom.toFixed(1)}%</div>`
            );
        }
        if (otherWisdom > 0) {
            lines.push(
                `<div style="color: #ffdd88; font-size: 0.8em; padding-left: 10px;"><span style="color: ${GAME_COLORS.textDim};">MooPass / guild / scroll:</span> +${otherWisdom.toFixed(1)}%</div>`
            );
        }
        lines.push('</div>');
    }
    lines.push('</div>');

    lines.push('</div>'); // Close grid
    lines.push('</div>'); // Close fold body
    lines.push('</div>'); // Close stats section

    // Read once and shared by both sections below it, the way the panel's other lookups
    // (protection item, protect-from level) are read once by the caller and threaded through.
    const targetLevelForPanel = getTargetLevelFromUI(panel) ?? runningPanelLevel(panel, 'target');
    // The panel's own item: a running enhance on some other item says nothing about this one
    const currentLevelForPanel = getCurrentEnhancementLevel(panel, itemDetails.hrid);

    lines.push(
        unlimitedRepeatHTML({
            panel,
            itemDetails,
            currentLevel: currentLevelForPanel,
            targetLevel: targetLevelForPanel,
            protectFromLevel,
            protectionItemHrid,
        })
    );

    // Costs by level table for all 20 levels
    const costsByLevel = generateCostsByLevelTable(
        panel,
        params,
        itemDetails,
        protectFromLevel,
        enhancementCosts,
        protectionItemHrid,
        perActionTime,
        targetLevelForPanel
    );
    lines.push(costsByLevel.html);
    lines.push(testerRouteHTML(itemDetails));
    lines.push(
        protectSweepHTML({
            params,
            itemDetails,
            targetLevel: targetLevelForPanel,
            protectFromLevel,
            enhancementCosts,
            protectionItemHrid,
            protectionItemLevel: protectionItemHrid ? getProtectionItemLevelFromUI(panel) : 0,
            perActionTime,
            currentLevel: currentLevelForPanel,
            mirrorSummary: costsByLevel.mirrorSummary,
        })
    );

    // Materials cost section (if enhancement costs exist) - just show per-attempt materials
    if (enhancementCosts && enhancementCosts.length > 0) {
        lines.push('<div style="margin-top: 12px; background: rgba(0,0,0,0.2); padding: 8px; border-radius: 4px;">');
        lines.push(
            '<div style="color: #ffa500; font-weight: bold; margin-bottom: 6px; font-size: 0.95em;">Materials Per Attempt:</div>'
        );

        // Get game data for item names
        const gameData = dataManager.getInitClientData();

        // Materials per attempt with pricing
        enhancementCosts.forEach((cost) => {
            const itemDetail = gameData.itemDetailMap[cost.itemHrid];
            const itemName = itemDetail ? itemDetail.name : cost.itemHrid;

            const itemPrice = materialUnitPrice(cost.itemHrid);

            const totalCost = cost.count * itemPrice;
            const formattedCount = Number.isInteger(cost.count)
                ? cost.count.toLocaleString()
                : cost.count.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            const priceText =
                itemPrice > 0 ? `@${itemPrice.toLocaleString()} → ${totalCost.toLocaleString()}` : 'no price';
            lines.push(
                `<div style="font-size: 0.85em; color: #ccc;">${formattedCount}× ${itemName} <span style="color: #888;">(${priceText})</span></div>`
            );
        });

        // Show protection item cost if protection is active (level 2+) AND item is equipped
        if (protectFromLevel >= 2) {
            if (protectionItemHrid) {
                const protectionItemDetail = gameData.itemDetailMap[protectionItemHrid];
                const protectionItemName = protectionItemDetail?.name || protectionItemHrid;

                // Get protection item price
                const protectionPrice = slotProtectionPrice(
                    protectionItemHrid,
                    itemDetails.hrid,
                    getProtectionItemLevelFromUI(panel)
                );
                const priceText = protectionPrice > 0 ? `@${protectionPrice.toLocaleString()}` : 'no price';

                lines.push(
                    `<div style="font-size: 0.85em; color: #ffa500; margin-top: 4px;">1× ${protectionItemName} <span style="color: #888;">(if used) (${priceText})</span></div>`
                );
            }
        }

        lines.push('</div>');
    }

    // Footer notes
    lines.push(
        '<div style="margin-top: 8px; color: ' + GAME_COLORS.textDim + '; font-size: 0.75em; line-height: 1.3;">'
    );

    // Only show protection note if actually using protection
    if (protectFromLevel >= 2) {
        lines.push(`• Protection active from +${protectFromLevel} onwards (enhancement level -1 on failure)<br>`);
    } else {
        lines.push('• No protection used (all failures return to +0)<br>');
    }

    lines.push('• Attempts and time are statistical averages<br>');

    lines.push(
        `• Action time: ${perActionTime.toFixed(2)}s (includes ${(speedBreakdown.total * 100).toFixed(1)}% speed bonus)`
    );
    lines.push('</div>');

    lines.push('</div>'); // Close targets section
    lines.push('</div>'); // Close main container

    return lines.join('');
}

/**
 * Find the "Current Action" tab button (cached on panel for performance)
 * @param {HTMLElement} panel - Enhancement panel element
 * @returns {HTMLButtonElement|null} Current Action tab button or null
 */
function findCurrentActionTab(panel) {
    // Check if we already cached it
    if (panel._cachedCurrentActionTab) {
        return panel._cachedCurrentActionTab;
    }

    // Walk up the DOM to find tab buttons (only once per panel)
    let current = panel;
    let depth = 0;
    const maxDepth = 5;

    while (current && depth < maxDepth) {
        const buttons = Array.from(current.querySelectorAll('button[role="tab"]'));
        const currentActionTab = buttons.find((btn) => btn.textContent.trim() === 'Current Action');

        if (currentActionTab) {
            // Cache it on the panel for future lookups
            panel._cachedCurrentActionTab = currentActionTab;
            return currentActionTab;
        }

        current = current.parentElement;
        depth++;
    }

    return null;
}

/**
 * Inject enhancement display into panel
 * @param {HTMLElement} panel - Action panel element
 * @param {string} html - HTML to inject
 */
function injectDisplay(panel, html) {
    const existing = panel.querySelector('#mwi-enhancement-stats');

    // The calculator is never added to the Current Action tab. Pressing Enhance switches the game to that tab
    // and leaves the calculator on screen, though, so one already there is redrawn in place: the run's
    // Conservation and loadout change its figures, and skipping the redraw froze the pre-run ones
    const currentActionTab = findCurrentActionTab(panel);
    if (currentActionTab && !existing) {
        // Check if Current Action tab is active
        if (
            currentActionTab.getAttribute('aria-selected') === 'true' ||
            currentActionTab.classList.contains('Mui-selected') ||
            currentActionTab.getAttribute('tabindex') === '0'
        ) {
            return;
        }
    }

    // Save expand state before removing existing display
    const expandedSections = new Set();
    if (existing) {
        existing.querySelectorAll('.mwi-enh-toggle').forEach((toggle) => {
            const target = existing.querySelector(`#${toggle.dataset.target}`);
            if (target && target.style.display !== 'none') {
                expandedSections.add(toggle.dataset.target);
            }
        });
        existing.remove();
    }

    // Create container
    const container = document.createElement('div');
    container.id = 'mwi-enhancement-stats';
    container.innerHTML = html;
    // Phone-width layout rules and the breakpoint listener (idempotent; inert on wider screens)
    ensureEnhancementMobileStyles();

    // Wide: after the drop table or exp gain, else the end of the panel. Phone: the end of the panel,
    // so the calculator can span both columns
    placeCalculator(panel, container);

    // Fold the sub-sections the player has folded
    applyFolds(container);
    container.querySelectorAll('.mwi-enh-fold').forEach((title) => {
        const toggleFold = () => {
            const key = title.dataset.enhFold;
            sectionFolded = { ...sectionFolded, [key]: sectionFolded[key] !== true };
            applyFolds(container);
            saveFolds();
        };
        title.addEventListener('click', toggleFold);
        title.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            toggleFold();
        });
    });

    // Attach click-to-expand handlers for stat breakdowns
    container.querySelectorAll('.mwi-tester-pin').forEach((btn) => {
        btn.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const openBill = missingMaterialsButton()?.openMaterialsList;
            const lines = [
                { itemHrid: btn.dataset.item, count: Number(btn.dataset.copies) || 0 },
                { itemHrid: MIRROR_HRID, count: Number(btn.dataset.mirrors) || 0 },
            ].filter((line) => line.count > 0);
            if (typeof openBill !== 'function') {
                btn.textContent = 'n/a';
                return;
            }
            btn.textContent = 'Pinning…';
            try {
                const ok = await openBill(lines, { enhancing: btn.dataset.item });
                btn.textContent = ok ? 'Pinned ✓' : 'Failed';
            } catch (error) {
                console.error('[EnhancementDisplay] Pinning the tester route failed:', error);
                btn.textContent = 'Failed';
            }
        });
    });
    container.querySelectorAll('.mwi-enh-toggle').forEach((toggle) => {
        toggle.addEventListener('click', () => {
            const target = container.querySelector(`#${toggle.dataset.target}`);
            if (!target) return;
            const arrow = toggle.querySelector('.mwi-enh-arrow');
            const isHidden = target.style.display === 'none';
            target.style.display = isHidden ? '' : 'none';
            if (arrow) arrow.textContent = isHidden ? '▾' : '▸';
        });
        // Restore previously expanded sections
        if (expandedSections.has(toggle.dataset.target)) {
            const target = container.querySelector(`#${toggle.dataset.target}`);
            if (target) {
                target.style.display = '';
                const arrow = toggle.querySelector('.mwi-enh-arrow');
                if (arrow) arrow.textContent = '▾';
            }
        }
    });

    // Attach event listener to expand costs table button
    const expandBtn = container.querySelector('#mwi-expand-costs-table-btn');
    if (expandBtn) {
        expandBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showCostsTableModal(container);
        });
        expandBtn.addEventListener('mouseenter', () => {
            expandBtn.style.background = BUTTON_LOOK.quiet.hover;
        });
        expandBtn.addEventListener('mouseleave', () => {
            expandBtn.style.background = BUTTON_LOOK.quiet.rest;
        });
    }
}

/**
 * Show costs table in expanded modal overlay
 * @param {HTMLElement} container - Enhancement stats container with the table
 */
function showCostsTableModal(container) {
    // Clone the table and its container
    const tableScroll = container.querySelector('#mwi-enhancement-table-scroll');
    if (!tableScroll) return;

    const table = tableScroll.querySelector('table');
    if (!table) return;

    // Create backdrop
    const backdrop = document.createElement('div');
    backdrop.id = 'mwi-costs-table-backdrop';
    Object.assign(backdrop.style, {
        position: 'fixed',
        top: '0',
        left: '0',
        width: '100%',
        height: '100%',
        background: 'rgba(0, 0, 0, 0.85)',
        zIndex: '10002',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
    });

    // Create modal
    const modal = document.createElement('div');
    modal.id = 'mwi-costs-table-modal';
    Object.assign(modal.style, {
        background: GAME_FRAME.background,
        border: GAME_FRAME.border,
        borderRadius: GAME_FRAME.borderRadius,
        color: GAME_COLORS.text,
        padding: '20px',
        minWidth: '800px',
        maxWidth: '95vw',
        maxHeight: '90vh',
        overflow: 'auto',
        boxShadow: GAME_FRAME.boxShadow,
    });

    // Clone and style the table
    const clonedTable = table.cloneNode(true);
    clonedTable.style.fontSize = '1em'; // Larger font

    // The table sits directly in the modal's own scroller here, so a sticky header does stick
    clonedTable.querySelectorAll('th').forEach((cell) => {
        cell.style.position = 'sticky';
        cell.style.top = '0';
        cell.style.background = GAME_FRAME.background;
    });

    // Update all cell padding for better readability
    const cells = clonedTable.querySelectorAll('th, td');
    cells.forEach((cell) => {
        cell.style.padding = '8px 12px';
    });

    modal.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; border-bottom: 1px solid ${GAME_COLORS.border}; padding-bottom: 10px;">
            <h2 style="margin: 0; color: ${GAME_COLORS.text}; font-size: 20px;">📊 Costs by Enhancement Level</h2>
            <button id="mwi-close-costs-modal" style="
                background: none;
                border: none;
                color: ${GAME_COLORS.text};
                cursor: pointer;
                font-size: 28px;
                padding: 0 8px;
                line-height: 1;
                transition: all 0.15s ease;
            " title="Close">×</button>
        </div>
        <div style="color: ${GAME_COLORS.textDim}; font-size: 0.9em; margin-bottom: 15px;">
            Full breakdown of enhancement costs for all levels
        </div>
    `;

    modal.appendChild(clonedTable);
    backdrop.appendChild(modal);
    markToolashaSurface(backdrop, 'modal');
    document.body.appendChild(backdrop);

    // Close button handler
    const closeBtn = modal.querySelector('#mwi-close-costs-modal');
    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            backdrop.remove();
        });
        closeBtn.addEventListener('mouseenter', () => {
            closeBtn.style.color = GAME_COLORS.bad;
        });
        closeBtn.addEventListener('mouseleave', () => {
            closeBtn.style.color = GAME_COLORS.text;
        });
    }

    // Backdrop click to close
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
            backdrop.remove();
        }
    });

    // ESC key to close
    const escHandler = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault(); // spent: a panel behind this stays open
            backdrop.remove();
            document.removeEventListener('keydown', escHandler);
        }
    };
    document.addEventListener('keydown', escHandler);

    // Remove ESC listener when backdrop is removed
    const observer = createMutationWatcher(
        document.body,
        () => {
            if (!document.body.contains(backdrop)) {
                document.removeEventListener('keydown', escHandler);
                observer();
            }
        },
        { childList: true }
    );
}
