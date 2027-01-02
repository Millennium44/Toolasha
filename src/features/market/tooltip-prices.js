/**
 * Market Tooltip Prices Feature
 * Adds market prices to item tooltips
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import marketAPI from '../../api/marketplace.js';
import profitCalculator from './profit-calculator.js';
import { calculateTooltipCraftProfit, tooltipScrollSignature } from './tooltip-tile-scrolls.js';
import { tileScrollMarker, tileScrollTitle } from '../actions/tile-scrolls.js';
import alchemyProfitCalculator from './alchemy-profit-calculator.js';
import {
    BOUGHT_COPIES_NOTE,
    boundHeldHour,
    boundResultHour,
    boundSellRouteHour,
    VOLUME_DWELL_MS,
    VOLUME_NOT_KNOWN,
    volumeUnknown,
    catalystNote,
    boundOnCatalysts,
    copyPremium,
    tradedByResult,
    volumeItemsOf,
} from './alchemy-hour-bound.js';
import { otherCatalysts } from '../../utils/alchemy-buys.js';
import {
    alchemyUsualNote,
    characterGuard,
    craftUsualNote,
    retransmuteUsualNote,
    sellRouteUsualNote,
} from './usual-price-note.js';
import {
    capProfitRateCached,
    liquidityCapEnabled,
    liquidityMarkerHtml,
    prefetchLiquidity,
    sellsFromProfitData,
} from '../../utils/liquidity-cap.js';
import expectedValueCalculator from './expected-value-calculator.js';
import {
    calculateEnhancementPath,
    buildEnhancementTooltipHTML,
    buildEnhancementMilestonesHTML,
    installEnhancementSourceToggle,
    uninstallEnhancementSourceToggle,
} from '../enhancement/tooltip-enhancement.js';
import { enhancementParamsFor } from '../enhancement/enhancement-params-source.js';
import { calculateGatheringProfit } from '../actions/gathering-profit.js';
import {
    numberFormatter,
    formatKMB,
    networthFormatter,
    formatPercentage,
    isAbbreviationEnabled,
    timeReadable,
} from '../../utils/formatters.js';
import { getItemPrice, getItemPriceInfo, getItemPrices } from '../../utils/market-data.js';
import { getProductionCostDetailed } from '../../utils/enhancement-pricing.js';
import { applyLoadoutLevelToGameLines } from '../../utils/loadout-tooltip-rewrite.js';
import { getAlchemyOutputShopValue } from '../../utils/alchemy-shop-value.js';
import { patientTickPrice } from '../../utils/patient-tick.js';
import { cannotBuy, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { currentPricingSideChoice } from '../../utils/pricing-side-select.js';
import { explainAbilityCost } from '../../utils/ability-cost-calculator.js';
import { resolveItemPrice, calculatePriceAfterTax, calculateValueAfterTax } from '../../utils/profit-helpers.js';
import {
    MARKET_TAX,
    COWBELL_BAG_HRID,
    COWBELL_BAG_TAX,
    SELL_TAX_EXCLUDED_TOOLTIP,
} from '../../utils/profit-constants.js';
import dom from '../../utils/dom.js';
import { sellTaxMarker } from '../../utils/sell-tax-marker.js';
import { shortDuration } from '../../utils/overlay-format.js';
import { describeAssumedCape } from '../../utils/untradable-cape.js';
import { parseItemCount, parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { getKeyCostInfo } from '../../utils/key-cost.js';
import { describeChestValue } from '../../utils/chest-value-minimum.js';
import { calculateArtisanBonus } from '../../utils/material-calculator.js';
import { artisanPerCraftUnits } from '../../utils/artisan-material-mode.js';
import { getActionHridFromName, getActionHridFromFiber } from '../../utils/game-lookups.js';
import { findProducingAction } from '../../utils/production-index.js';
import { craftingPlanCalculator, guildXpTracker } from '../../utils/bundle-bridge.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import { parseWearable, highestOwnedEnhancements, resolveEnhancementLevel } from '../../utils/loadout-equipment.js';
import { isTrialMaxxingInstalled } from '../../utils/trialmaxxing-dom.js';
import { trialSignup } from '../../utils/trial-signup.js';
import { maxLevel } from '../../utils/game-maximums.js';
import {
    CHAIN_MAX_DEPTH,
    bestSelfUseCandidate,
    decomposeStepTerms,
    ownUseUnitCost,
    selfUseDecompose,
    selfUseDecomposeChain,
    selfUseTransmuteHeld,
    untaxedContainerValue,
} from '../../utils/self-use-alchemy.js';
import { maximizeChainRatio } from '../../utils/decompose-chain-value.js';
import { getScrollBuffSeconds } from '../../utils/scroll-buff.js';
import { coveredByTransmuteCalculator } from '../../utils/book-transmute.js';
import { retransmuteClockPlan, describeRetransmutePolicy, RETRANSMUTE_SETTING } from '../../utils/retransmute-value.js';
import selfUseWanted, {
    KEEP_SECTION_CLASS,
    MARK_MEANING_SETTING,
    getMarkMeaning,
    buildKeepChipHTML,
    isKeptForSelfUse,
    relabelKeepChips,
    selfUseFootnote,
    installKeepToggle,
    uninstallKeepToggle,
} from './self-use-wanted.js';
import {
    addVolumeCapChip,
    installVolumeCapKey,
    uninstallVolumeCapKey,
    volumeCapMode,
} from '../../utils/volume-cap-key.js';
import {
    liveAlternatives,
    settleAlternatives,
    liveSellRoutes,
    stopInsteadListeners,
    INSTEAD_SETTING,
    SELLING_SETTING,
    GOLD_RATE_SETTING,
} from './alchemy-instead-of-buying.js';
import {
    liveCraftRoutes,
    settleCraftRoutes,
    clearCraftSellCache,
    CRAFT_SELLING_SETTING,
    MIN_BUYER_PERCENT,
} from './craft-instead-of-selling.js';

// Compiled regex patterns (created once, reused for performance)
const REGEX_ENHANCEMENT_STRIP = /\s*\+\d+$/;
const REGEX_REFINED_STAR = /\s*★/g;

// Once-per-session canary for tooltip shape drift. Tooltips are hover-transient,
// so the startup anchor canary can never see one — this in-handler check is the
// only place a rename of the tooltip content classes can be caught instead of
// failing every price injection silently, one bare return at a time.
let tooltipShapeWarned = false;

// Every section this module injects has its own toggle, but they all share one
// DOM observer and the same "anything to do?" guards. Init and those guards key
// off this list so that enabling any one feature — even with prices off — still
// draws it, instead of a blank tooltip because the observer never started.
const TOOLTIP_FEATURE_SETTINGS = [
    'itemTooltip_prices',
    'itemTooltip_pinTop',
    'itemTooltip_expectedValue',
    'itemTooltip_profit',
    'itemTooltip_multiActionProfit',
    'itemTooltip_selfUseAlchemy',
    'itemTooltip_alchemyInsteadOfBuying',
    'itemTooltip_alchemyInsteadOfSelling',
    'itemTooltip_selfUseKeepChip',
    'itemTooltip_gathering',
    'itemTooltip_gatheringRareDrops',
    'itemTooltip_abilityStatus',
    'itemTooltip_abilityFreshCost',
    'itemTooltip_enhancementPath',
    'itemTooltip_enhancementMilestones',
    'itemTooltip_loadoutMarks',
];

/** Names the signed-up trial loadout an item is in; offered only beside TrialMaxxing (features/guild/trial-gear-guard) */
const TRIAL_GUARD_SETTING = 'notifications_trialGearGuard';

/** @returns {boolean} Whether the trial loadout line is wanted, asked each time */
function trialLineWanted() {
    return Boolean(config.getSetting(TRIAL_GUARD_SETTING)) && isTrialMaxxingInstalled();
}

/** The setting that shows the Keep chip (and arms K) on tooltips */
const KEEP_CHIP_SETTING = 'itemTooltip_selfUseKeepChip';

/** The held-materials line in the profit section */
const HELD_CRAFT_SETTING = 'itemTooltip_heldCraftCompare';

/** Hover text on every self-use alchemy line. */
function selfUseTitle() {
    const marksSell = getMarkMeaning() === 'sell';
    return (
        (marksSell
            ? 'Self-use: an output marked as sold is valued at what selling it would bring after tax; every other ' +
              'output at what you would pay to buy it under your pricing mode, with no sales tax. '
            : 'Self-use: an output marked "Keep for self-use" is valued at what you would pay to buy it under your ' +
              'pricing mode, with no sales tax; every other output at what selling it would bring after tax. ') +
        'Decompose costs the item at the cheaper of making or buying it; a held item being transmuted costs ' +
        'what selling it would bring after tax.'
    );
}

/** Which figure the "Instead of buying" headline highlights: perUnit (default), perHour or grossPerHour */
const INSTEAD_HEADLINE_SETTING = 'itemTooltip_alchemyInsteadHeadline';

/** The "Instead of buying" section's class */
const INSTEAD_SECTION_CLASS = 'mwi-alchemy-instead';

/** A self-use line's hourly figure as printed: the word alone for a rarely sold item */
function selfUseHourText(bound, lowerBound) {
    if (bound.perHour === null) return bound.supply.label;
    const held = bound.supply ? ` (${bound.supply.label})` : '';
    return `${lowerBound}${formatKMB(bound.perHour)}/hr${held}`;
}

/** The "Instead of selling" section's class */
const SELLING_SECTION_CLASS = 'mwi-alchemy-instead-selling';

/** The craft routes' own section, drawn when no alchemy line opened the "Instead of selling" one */
const CRAFT_SECTION_CLASS = 'mwi-craft-instead-selling';

/**
 * The outputs a route could not price, named for its hover. A crate on the list (it opens into a loot table) is one
 * whose contents are only partly priced, so it says so.
 * @param {Array<string>|undefined} hrids
 * @param {(hrid: string) => string} nameOf
 * @param {(hrid: string) => boolean} [isCrate]
 * @returns {string} e.g. "no price for: Medium Artisan's Crate (some contents)", or '' when none
 */
export function unpricedNote(hrids, nameOf, isCrate = () => false) {
    const names = [...new Set(hrids || [])].map((hrid) => `${nameOf(hrid)}${isCrate(hrid) ? ' (some contents)' : ''}`);
    return names.length ? `no price for: ${names.join(', ')}` : '';
}

/**
 * Whether an item opens into a loot table (a crate, chest or box).
 * @param {string} hrid
 * @returns {boolean}
 */
function isCrate(hrid) {
    return Array.isArray(dataManager.getInitClientData?.()?.openableLootDropMap?.[hrid]);
}

/** Where the gold rate is set, named in the hover so a player can find it (settings-schema.js holds both names) */
export const GOLD_RATE_WHERE = 'Settings → Missing Materials & Crafting Plan → "Your gold rate (gold/hr)"';

/**
 * The hover's last sentence: what the alchemy time is charged at, and where that is set.
 * @returns {string}
 */
function goldRateSentence() {
    const rate = Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);
    return rate > 0
        ? `The alchemy time is charged at your gold rate, ${formatKMB(rate)}/hr (${GOLD_RATE_WHERE}).`
        : `The alchemy time is left free; set a gold rate to charge it (${GOLD_RATE_WHERE}).`;
}

/**
 * Hover text on every "Instead of buying" line, following what a K mark means.
 * @returns {string}
 */
export function insteadTitle() {
    const outputs =
        getMarkMeaning() === 'sell'
            ? 'every other output kept and valued at your buy price (or sold at your sell price after tax when marked with K)'
            : 'every other output sold at your sell price after tax (or valued at your buy price when marked "Keep for self-use")';
    return (
        'Instead of buying: the source bought at your buy price and decomposed or transmuted, the catalyst and tea at ' +
        `your buy price, ${outputs}, divided by the expected units of this item per action. Estimated prices are ` +
        `left out. ${goldRateSentence()}`
    );
}

/**
 * Text made safe for a double-quoted HTML attribute (hover text).
 * @param {string} text
 * @returns {string}
 */
function escapeAttribute(text) {
    return String(text).replace(/&/g, '&amp;').replaceAll('"', '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Hover text on every "Instead of selling" line. K marks do not apply: every output is sold.
 * @returns {string}
 */
export function sellingTitle() {
    return (
        'Instead of selling: one unit you hold, decomposed, transmuted or coinified, against selling it at your sell ' +
        'price after tax. The catalyst and tea are bought at your buy price and every output is sold at your sell ' +
        `price after tax (K marks do not apply). Estimated prices are left out. ${goldRateSentence()}`
    );
}

/**
 * Hover text on every "Craft ..." line under "Instead of selling".
 * @returns {string}
 */
function craftSellingTitle() {
    return (
        'Instead of selling: craft the item you hold into a product that uses it and sell that. The held units ' +
        'it uses are charged at what selling them brings after tax, every other input at your buy price, and the time at ' +
        `your gold rate. Bonus drops are not counted. Estimated and custom prices are left out. Gray: the best buy ` +
        `offer is under ${MIN_BUYER_PERCENT}% of the asking price, or there is none. ${goldRateSentence()}`
    );
}

/**
 * What buyers pay on a gray "Instead of selling" line. The line has to fit one row, so it rounds to one decimal and
 * the hover gives the closer figure.
 * @param {number|null} buyersPay
 * @param {number} [decimals=1]
 * @returns {string}
 */
function offersText(buyersPay, decimals = 1) {
    return buyersPay > 0 ? `buyers pay ${formatKMB(buyersPay, decimals)}` : 'no buy offers';
}

/**
 * Units of an input per finished item, which Artisan and a recipe that makes several a craft leave fractional: one
 * gem crushed into 15 is 0.0667 a piece, not "0".
 * @param {number} units
 * @returns {string}
 */
function unitsText(units) {
    return units < 1000 ? String(Number(units.toPrecision(3))) : formatKMB(units);
}

/**
 * What the player's buy price is called on the "Instead of buying" detail line: the book side
 * their Buy setting prices at, and "+1" when it is a patient tick.
 * @returns {string} "ask", "bid" or "bid +1"
 */
function buySideWord() {
    const choice = currentPricingSideChoice('buy');
    if (choice === 'patientTick') return 'bid +1';
    return choice === 'patient' ? 'bid' : 'ask';
}

/**
 * Units per hour for the "Instead of buying" rate wording: whole numbers, one decimal under 10.
 * @param {number} unitsPerHour
 * @returns {string}
 */
function formatInsteadUnitsPerHour(unitsPerHour) {
    if (unitsPerHour < 10) return unitsPerHour.toFixed(1);
    return unitsPerHour >= 1000 ? formatKMB(unitsPerHour) : String(Math.round(unitsPerHour));
}

/** The heading and list wrapper every tooltip section uses, matching the "Profits:" section */
function sectionHeading(text) {
    return `<div style="font-weight: bold; margin-bottom: 4px;">${text}</div><div style="font-size: 0.9em; margin-left: 8px;">`;
}

/**
 * The muted last line of the "Instead of buying" group for an ability book the Item Dictionary's transmuting
 * calculator covers: where to find how many source items a number of books takes. Nothing for any other item,
 * or while the book calculator's own setting is off (the dictionary then draws no calculator).
 * @param {string} itemHrid
 * @returns {string}
 */
function calculatorHintHTML(itemHrid) {
    if (!itemHrid || !config.getSetting('skillbook')) return '';
    if (!coveredByTransmuteCalculator(itemHrid, dataManager.getInitClientData()?.itemDetailMap)) return '';
    return (
        `<div style="opacity: 0.7; font-size: 0.9em; margin-top: 2px;">` +
        'Amounts: item dictionary \u2192 Get it by transmuting</div>'
    );
}

/** Most estimated outputs a note names before summarizing the rest */
const ESTIMATED_PRICE_NAMES = 3;

/**
 * The note under an alchemy row whose figure counts some output at an estimate, not at a market order. Assumed
 * capes are left out: they have their own note.
 * @param {Object} profit - A calculator result shown on the tooltip
 * @param {(hrid: string) => string} nameOf
 * @returns {{text: string, title: string}|null} Unescaped text and hover; null when nothing is estimated
 */
export function estimatedPriceNote(profit, nameOf) {
    const capes = new Set((profit.assumedCapes || []).map((entry) => entry.itemHrid));
    const drops = profit.dropRevenues || [];
    const revenueOf = (hrid) =>
        drops.reduce((sum, drop) => (drop.itemHrid === hrid ? sum + (drop.revenuePerHour || 0) : sum), 0);
    const hrids = [...new Set(profit.estimatedOutputs || [])]
        .filter((hrid) => !capes.has(hrid))
        .sort((a, b) => revenueOf(b) - revenueOf(a));
    if (hrids.length === 0) return null;

    const named = hrids.slice(0, ESTIMATED_PRICE_NAMES).map((hrid) => {
        const price = drops.find((drop) => drop.itemHrid === hrid)?.price;
        return price > 0 ? `${nameOf(hrid)} ~${formatKMB(price)}` : nameOf(hrid);
    });
    const rest = hrids.length - named.length;
    if (rest > 0) named.push(`+${rest} more`);
    return {
        text: `Estimated price: ${named.join(', ')}`,
        title:
            'No usable market order (none, or with price checks on, one far from the usual price), so a usual or official value stands ' +
            `in and the profit may not be reached: ${hrids.map(nameOf).join(', ')}`,
    };
}

/**
 * How a result worked out at buyers' prices (`resultAtBuyersPrices`) may be shown. The calculator fills a missing bid
 * with a usual price, so whether anyone is buying is read off the market itself.
 * @param {Object} result - A Decompose or Transmute result at buyers' prices
 * @returns {{missing: string[], nobody: boolean, standIn: string[], floor: boolean, ceiling: boolean}} `missing`:
 *   outputs nobody is buying (`nobody` when that is every output of the action itself); `standIn`: outputs whose buy
 *   offer is too far from the usual price, or a bonus crate holding something nobody is buying, so a usual price is
 *   counted; `floor`: a bonus crate holds something with no price at all; `ceiling`: a tea's cost is left out
 */
export function readBuyers(result) {
    const alchemy = dataManager.getItemDetails(result.itemHrid)?.alchemyDetail;
    const rows = (result.actionType === 'transmute' ? alchemy?.transmuteDropTable : alchemy?.decomposeItems) || [];
    // A returned copy of the input is used again, never sold
    const own = new Set(rows.map((row) => row.itemHrid).filter((hrid) => hrid !== result.itemHrid));
    if (result.actionType === 'decompose' && result.enhancementLevel > 0) own.add('/items/enhancing_essence');

    const missing = new Set();
    const standIn = new Set();
    let floor = false;
    const unpriced = new Set(result.unpricedOutputs || []);
    for (const hrid of new Set([...unpriced, ...(result.estimatedOutputs || [])])) {
        if (!own.has(hrid) && dataManager.getItemDetails(hrid)?.isOpenable) {
            if (unpriced.has(hrid)) floor = true;
            else standIn.add(hrid);
        } else if (marketAPI.getPrice(hrid)?.bid > 0) {
            standIn.add(hrid);
        } else {
            missing.add(hrid);
        }
    }
    // A token is worth what the best thing it buys sells for, so that thing needs the buyer
    for (const { itemHrid, sourceItemHrid } of result.shopValuedOutputs || []) {
        if (!sourceItemHrid) continue;
        const offer = alchemyProfitCalculator.atBuyersPrices(() =>
            getItemPriceInfo(sourceItemHrid, { mode: 'bid', side: 'sell' })
        );
        if (!offer.estimated) continue;
        if (marketAPI.getPrice(sourceItemHrid)?.bid > 0) standIn.add(itemHrid);
        else missing.add(itemHrid);
    }
    return {
        missing: [...missing],
        nobody: own.size > 0 && [...own].every((hrid) => missing.has(hrid)),
        standIn: [...standIn],
        floor,
        ceiling: Boolean(result.hasMissingPrices),
    };
}

/**
 * What an alchemy row adds about selling straight to buyers: the hourly profit, or that buyers are missing.
 * @param {{perHour: number, missing: string[], nobody: boolean, standIn: string[], floor: boolean,
 *   ceiling: boolean, excludeSellTax?: boolean}|null} buyers - See {@link readBuyers}; `excludeSellTax` when no tax
 *   was taken, which marks the figure as it marks the row's
 * @param {number} listedPerHour - The row's own hourly figure
 * @param {(hrid: string) => string} nameOf
 * @returns {{text: string, title: string}|null} Unescaped text and hover; null when it would repeat the row's figure
 */
export function buyersNote(buyers, listedPerHour, nameOf) {
    if (!buyers) return null;
    const names = (hrids) => hrids.map(nameOf).join(', ');
    if (buyers.missing.length > 0) {
        return {
            text: buyers.nobody ? 'no buyers' : 'not all have buyers',
            title: `Nobody has a buy offer up for: ${names(buyers.missing)}. So there is no figure for selling straight to buyers`,
        };
    }
    const figure = formatKMB(buyers.perHour);
    if (!Number.isFinite(buyers.perHour) || figure === formatKMB(listedPerHour)) return null;
    const rough = buyers.standIn.length > 0 || (buyers.floor && buyers.ceiling);
    const mark = rough ? '~' : buyers.floor ? '≥' : buyers.ceiling ? '≤' : '';
    const lines = [
        'Profit per hour selling straight to buyers at their best offer, instead of listing at the sell price',
    ];
    if (buyers.standIn.length > 0) {
        lines.push(`No usable buy offer, so a usual price is counted: ${names(buyers.standIn)}`);
    }
    if (buyers.floor) lines.push('Something it makes has no price and is left out');
    if (buyers.ceiling) lines.push('A tea has no market price, so its cost is left out');
    if (buyers.excludeSellTax) lines.push(SELL_TAX_EXCLUDED_TOOLTIP);
    return { text: `${mark}${figure}${sellTaxMarker(buyers.excludeSellTax)} to buyers`, title: lines.join('\n') };
}

/**
 * The dim notes under an alchemy row that values untradable capes at an assumption: the cape being
 * transmuted, and a count of the other capes the row values the same way.
 * @param {Array<Object>} profits - Calculator results shown on the tooltip
 * @param {string} itemHrid - The hovered item
 * @returns {string[]} Escaped note lines (empty when no row used an assumed cape)
 */
function assumedCapeNotes(profits, itemHrid) {
    const capes = profits.flatMap((profit) => (Array.isArray(profit.assumedCapes) ? profit.assumedCapes : []));
    const notes = [];
    const own = capes.find((entry) => entry.itemHrid === itemHrid);
    if (own) {
        const name = dataManager.getItemDetails(itemHrid)?.name || itemHrid;
        notes.push(describeAssumedCape(own, name, (n) => formatKMB(Math.round(n))));
    }
    const others = new Set(capes.filter((entry) => entry.itemHrid !== itemHrid).map((entry) => entry.itemHrid)).size;
    if (others > 0) {
        notes.push(
            `${others} other untradable cape${others === 1 ? '' : 's'} this can return ${others === 1 ? 'is' : 'are'} valued the same way, never taxed.`
        );
    }
    return notes.map((text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;'));
}

/** Most kept outputs a self-use label names before summarizing the rest */
const SELF_USE_KEEP_NAMES = 2;

/** Whether any tooltip-injection feature is enabled. */
function anyTooltipFeatureEnabled() {
    return TOOLTIP_FEATURE_SETTINGS.some((id) => config.getSetting(id)) || trialLineWanted();
}

/**
 * Get the items sprite URL from the DOM (matches pattern used across other display modules)
 * @returns {string|null} Sprite URL or null if not found
 */
function getItemsSpriteUrl() {
    const el = document.querySelector('use[href*="items_sprite"]');
    return el ? el.getAttribute('href').split('#')[0] : null;
}

/**
 * Format price for tooltip display based on user setting
 * @param {number} num - The number to format
 * @returns {string} Formatted number
 */
function formatTooltipPrice(num) {
    const useKMB = isAbbreviationEnabled();
    return useKMB ? networthFormatter(num) : numberFormatter(num);
}

/**
 * The highest level a cumulative experience total has reached.
 *
 * @param {number[]} table - The game's cumulative `levelExperienceTable`
 * @param {number} experience - A cumulative experience total
 * @returns {number|null} The level, or null without a table to read
 */
function levelAtExperience(table, experience) {
    if (!Array.isArray(table)) return null;
    let reached = 0;
    for (let level = 1; level < Math.min(table.length, 201); level++) {
        if (table[level] <= experience) reached = level;
        else break;
    }
    return reached;
}

/**
 * TooltipPrices class handles injecting market prices into item tooltips
 */
/**
 * The order-book side a `profitCalc_pricingMode` buys at.
 *
 * Same table `getPricingMode` applies for `{ context: 'profit', side: 'buy' }`,
 * duplicated rather than called because this module holds a plain profitData
 * object, not an item hrid. Acquiring is always a buy, so only the buy column
 * matters: 'conservative' and 'hybrid' insta-buy at ask, 'optimistic' and
 * 'patientBuy' wait at bid. An unrecognised mode falls to ask exactly as
 * `getPricingMode` does, so the two halves still agree.
 *
 * @param {string|undefined} pricingMode - `profitData.pricingMode`
 * @returns {'ask'|'bid'}
 */
function ownUseBuyBasis(pricingMode) {
    const mode = pricingMode || config.getSettingValue('profitCalc_pricingMode', 'hybrid');
    return mode === 'optimistic' || mode === 'patientBuy' ? 'bid' : 'ask';
}

/**
 * Buying versus making, for an item that will be consumed rather than sold.
 *
 * Every profit figure in this module is a seller's: the crafted output is
 * priced at market minus the sales tax, because the question is "should I
 * craft this to sell". A dungeon key or a meal is never sold, so that tax
 * belongs on neither side here — buying costs whatever acquiring it costs
 * under the user's pricing mode, and making costs the materials and teas your
 * own bench burns per finished item (efficiency and Gourmet included, which is
 * why the per-hour figures are the ones divided: teas amortize over the extra
 * actions efficiency repeats).
 *
 * Both sides are quoted on that one mode. The make side already is, because
 * every material and tea was resolved at `{ context: 'profit', side: 'buy' }`;
 * the buy side reads the same mode off `profitData.pricingMode` so the
 * comparison cannot be half optimistic and half conservative. Costing the
 * materials at bid while quoting the alternative at ask would tilt every such
 * line toward "make is cheaper" by the width of the spread.
 *
 * Deliberately not the same model as the dungeon ROI board's `describeKeyCost`:
 * that one prices a replacement key from its own recipe's materials alone,
 * each bought at the market (never itself recrafted), with no tea cost — a
 * board ranking dungeons must not move with whichever teas happen to be
 * equipped. This line is about the bench as it stands right now, teas and
 * all, so the two can quote different make costs for the same key and both be
 * right about their question.
 *
 * @param {Object|null} profitData - From `profitCalculator.calculateProfit`
 * @param {Object|null} [actionDetail] - The producing action's detail, for the
 *   multi-output gate; null skips that gate rather than failing it
 * @returns {{make: number, buy: number|null, saves: number|null,
 *   cheaper: 'make'|'buy'|'even'|null, priceBasis: 'ask'|'bid'}|null} The
 *   comparison, or null when the make side cannot be priced. `priceBasis` is
 *   the order-book side the buy figure came from — and would have come from
 *   had one been listed, so a null `buy` can still say which book was empty.
 */
export function ownUseCompare(profitData, actionDetail = null) {
    // A recipe with several outputs bills its whole bench spend to whichever
    // output the calculator picked, so a per-item make figure for that output
    // charges it for items the other outputs also are. No single-output split
    // is honest without pricing the co-products, so say nothing.
    if ((actionDetail?.outputItems?.length ?? 0) > 1) {
        return null;
    }

    // An unpriceable material or tea was costed at zero upstream, which here
    // would dress a bench that cannot be priced up as one that is cheap
    const unpriced = (entries) => Array.isArray(entries) && entries.some((entry) => entry.missingPrice);
    if (unpriced(profitData?.materialCosts) || unpriced(profitData?.teaCosts)) {
        return null;
    }

    const madePerHour = Number(profitData?.totalItemsPerHour);
    const spendPerHour = Number(profitData?.materialCostPerHour) + Number(profitData?.totalTeaCostPerHour || 0);
    if (!Number.isFinite(madePerHour) || madePerHour <= 0 || !Number.isFinite(spendPerHour) || spendPerHour < 0) {
        return null;
    }
    const make = spendPerHour / madePerHour;

    const priceBasis = ownUseBuyBasis(profitData?.pricingMode);
    const itemPrice = profitData?.itemPrice;
    // A custom buy price is what the item costs this player, as it already is for the materials; 0 is free
    const info = profitData?.itemHrid
        ? getItemPriceInfo(profitData.itemHrid, { context: 'profit', side: 'buy' })
        : null;
    const custom = info?.source === 'custom';
    let buy = Number(custom ? info.price : itemPrice?.[priceBasis]);
    // Patient +1 tick, the same move getItemPriceInfo makes for a patient buy —
    // but not on a bid estimated from the value map, which has no queue to jump
    if (!custom && buy > 0 && priceBasis === 'bid' && !itemPrice?.bidEstimated) {
        buy = patientTickPrice(buy, 'buy', 'bid', {
            ask: Number(itemPrice?.ask),
            askEstimated: Boolean(itemPrice?.askEstimated),
            itemHrid: profitData?.itemHrid,
        });
    }
    if (!(buy > 0) && !custom) return { make, buy: null, saves: null, cheaper: null, priceBasis };

    const saves = Math.abs(buy - make);
    // Within a percent of the price you would pay the two are the same
    // decision, and calling a winner on that margin is precision the inputs do
    // not have. The band tracks the buy side deliberately: on a bid basis the
    // reference is lower, so the band narrows with the number it qualifies.
    const cheaper = saves < buy * 0.01 ? 'even' : make < buy ? 'make' : 'buy';
    return { make, buy, saves, cheaper, priceBasis, madePerHour, ...(custom ? { custom } : {}) };
}

/**
 * The own-use line's text and color, ready for the tooltip.
 *
 * The color carries the same answer the text does and never carries it alone:
 * profit green when making wins, loss red when buying does, informational blue
 * when the two are even or there is no buy price to compare against.
 *
 * @param {Object|null} comparison - From {@link ownUseCompare}
 * @returns {{text: string, color: string}|null} Null when there is nothing to say
 */
export function ownUseLine(comparison) {
    if (!comparison) return null;
    const make = formatKMB(comparison.make);
    const book = comparison.priceBasis === 'bid' ? 'bid' : 'ask';
    const basis = comparison.custom ? 'custom' : book;
    if (comparison.buy === null) {
        return { text: `Own use: make ≈${make} (no ${basis}s)`, color: config.COLOR_TOOLTIP_INFO };
    }
    // The basis rides on the buy figure rather than the end of the line: it
    // qualifies that number and nothing else, and the reader can no longer
    // assume ask.
    const buy = `${formatKMB(comparison.buy)} (${basis})`;
    if (comparison.cheaper === 'even') {
        return { text: `Own use: make ≈${make} vs buy ${buy} — even`, color: config.COLOR_TOOLTIP_INFO };
    }
    // The winning action is the subject of "saves". An unqualified "save" was
    // read as an endorsement of the bench the line sits on, so a line telling
    // you to buy still read as "crafting is worth it". The color repeats the
    // same answer and never carries it alone: profit green when the bench
    // wins, loss red when it does not. The percent is of the price avoided —
    // the side the cheaper choice spares you.
    const wins = comparison.cheaper === 'make' ? 'make' : 'buy';
    const avoided = comparison.cheaper === 'make' ? comparison.buy : comparison.make;
    const pct = ((comparison.saves / avoided) * 100).toFixed(0);
    // What an hour at the bench is worth, so it can be weighed against other actions. Buying takes no time, so a
    // line that says to buy has no hourly side
    const perHour = wins === 'make' ? comparison.saves * comparison.madePerHour : 0;
    const rate = perHour > 0 ? `, ${formatKMB(perHour)}/hr` : '';
    return {
        text: `Own use: make ≈${make} vs buy ${buy} — ${wins} saves ${formatKMB(comparison.saves)} (${pct}%)${rate}`,
        color: comparison.cheaper === 'make' ? config.COLOR_TOOLTIP_PROFIT : config.COLOR_TOOLTIP_LOSS,
    };
}

/**
 * Crafting with materials you already hold (dungeon drops, say) and selling the result, versus
 * selling those materials as they are.
 *
 * Every held input is worth what selling it would bring: its sell-side price under the pricing
 * mode, after the sales tax (no tax when the profit figures leave it out, so both sides match).
 * Coins are worth their face value. Teas are still bought. The output, bonus drops and Prosperity
 * stay exactly as the profit line above prices them. Per finished item, from that line:
 *   net = profitPerItem + costPerItem − held value per item
 * which takes the bought material cost back out and puts the held materials' sale value in. Per
 * item rather than per hour because a held upgrade input is not crafted, so its crafting time
 * (inside the hour figures when the upgrade item is costed as crafted) does not apply; the caller
 * passes a profit figure computed with the upgrade item owned for that case.
 *
 * @param {Object|null} profitData - From `profitCalculator.calculateProfit`
 * @param {Object|null} [actionDetail] - The producing action's detail, for the multi-output gate
 * @param {Object} opts
 * @param {(hrid: string) => number|{price: number|null, estimated?: boolean}|null} opts.sellOf - An input's
 *   sell-side price, before tax; as `getItemPriceInfo` returns it, so an estimate is known to be one
 * @param {Set<string>|null} [opts.held] - Inputs held; null means every input. The rest stay bought.
 * @returns {{net: number, heldValue: number, partlyUnpriced: boolean, estimated: boolean}|null} Per finished
 *   item; null when a held input, the output or a tea has no price, or the recipe has several outputs.
 *   `estimated`: a held input or the output has no order on its sell side and is valued at the game's value-map
 *   estimate
 */
export function heldCraftCompare(profitData, actionDetail = null, { sellOf, held = null } = {}) {
    // An Invigoration figure is two outcomes: compare each, then weigh the answers by the items each one makes
    const runs = profitData?.outcomeRuns;
    if (Array.isArray(runs) && runs.length > 1) {
        const parts = runs.map(({ weight, value }) => ({
            weight,
            compared: heldCraftCompareOutcome(value, actionDetail, { sellOf, held }),
        }));
        if (parts.some((part) => !part.compared)) return null;
        const total = parts.reduce((sum, part) => sum + part.weight, 0);
        if (!(total > 0)) return null;
        const mix = (field) => parts.reduce((sum, part) => sum + (part.weight / total) * part.compared[field], 0);
        return {
            net: mix('net'),
            heldValue: mix('heldValue'),
            partlyUnpriced: parts.some((part) => part.compared.partlyUnpriced),
            estimated: parts.some((part) => part.compared.estimated),
        };
    }
    return heldCraftCompareOutcome(profitData, actionDetail, { sellOf, held });
}

/**
 * One outcome of {@link heldCraftCompare}: a profit figure with a single set of drinks.
 * @param {Object|null} profitData - A single-outcome profit figure
 * @param {Object|null} actionDetail - As heldCraftCompare
 * @param {Object} opts - As heldCraftCompare
 * @returns {{net: number, heldValue: number, partlyUnpriced: boolean, estimated: boolean}|null}
 */
function heldCraftCompareOutcome(profitData, actionDetail, { sellOf, held }) {
    if (!profitData || typeof sellOf !== 'function') return null;
    if ((actionDetail?.outputItems?.length ?? 0) > 1) return null;
    // An enhanced upgrade input: the line would need that level's sale price, which a +0
    // tooltip does not know
    if (profitData.outputVariants) return null;
    // An output with no market price cannot be sold, which is the whole comparison
    if (profitData.outputPriceMissing) return null;
    if (Array.isArray(profitData.teaCosts) && profitData.teaCosts.some((entry) => entry.missingPrice)) return null;
    const materials = profitData.materialCosts;
    if (!Array.isArray(materials) || materials.length === 0) return null;

    const perAction = Number(profitData.outputAmount) * (1 + (Number(profitData.gourmetBonus) || 0));
    const profitPerItem = Number(profitData.profitPerItem);
    const costPerItem = Number(profitData.costPerItem);
    if (!(perAction > 0) || !Number.isFinite(profitPerItem) || !Number.isFinite(costPerItem)) return null;

    // The character-aware tax (none for Iron Cow), unless the profit figure leaves tax out
    const afterTax = (price) => (profitData.excludeSellTax ? price : calculatePriceAfterTax(price, MARKET_TAX));
    let heldPerAction = 0;
    let boughtPerAction = 0;
    // The output read the same way: a value-map estimate where its sell side has no orders is still a price to the
    // profit calculator, which only flags its own crafting-cost fallback
    const outputQuote = profitData.itemHrid ? sellOf(profitData.itemHrid) : null;
    let estimated = Boolean(profitData.outputPriceEstimated) || Boolean(outputQuote?.estimated);
    for (const material of materials) {
        const amount = Number(material.amount) || 0;
        if (held && !held.has(material.itemHrid)) {
            boughtPerAction += Number(material.totalCost) || 0;
            continue;
        }
        if (material.itemHrid === '/items/coin') {
            heldPerAction += amount;
            continue;
        }
        const quote = sellOf(material.itemHrid);
        const price = Number(quote && typeof quote === 'object' ? quote.price : quote);
        if (!(price > 0)) return null;
        // No order on that side: the price is the value map's estimate, not what selling it brings now
        if (quote?.estimated) estimated = true;
        heldPerAction += amount * afterTax(price);
    }
    const heldValue = heldPerAction / perAction;
    // Inputs left bought are still a cost; only the held ones are swapped for their sale value
    const net = profitPerItem + costPerItem - boughtPerAction / perAction - heldValue;
    return { net, heldValue, partlyUnpriced: Boolean(profitData.bonusRevenue?.hasMissingPrices), estimated };
}

/**
 * The held-materials line's text and color: profit green when crafting beats selling the
 * materials, loss red when it does not, informational blue on a lower bound or an estimated sale.
 * @param {Object|null} comparison - From {@link heldCraftCompare}
 * @returns {{text: string, color: string}|null}
 */
export function heldCraftLine(comparison) {
    if (!comparison) return null;
    const floor = comparison.partlyUnpriced ? '≥' : '';
    const sign = comparison.net > 0 ? '+' : '';
    let color = comparison.net >= 0 ? config.COLOR_TOOLTIP_PROFIT : config.COLOR_TOOLTIP_LOSS;
    if (comparison.partlyUnpriced || comparison.estimated) color = config.COLOR_TOOLTIP_INFO;
    const sale = comparison.estimated
        ? `they sell for ≈${formatKMB(comparison.heldValue)}, an item with no order priced at its estimate`
        : `they sell for ${formatKMB(comparison.heldValue)}`;
    return {
        text: `Held materials: craft ${floor}${sign}${formatKMB(comparison.net)}/item over selling them (${sale})`,
        color,
    };
}

/** The share of a craft's average material cost one unit must be worth for its Artisan save to be called out */
const ARTISAN_SWING_UNIT_SHARE = 0.05;

/**
 * A craft that pays on average only because Artisan sometimes saves a dear input. Rests on the measured rounding
 * rule: each craft consumes floor or ceil of count x (1 - artisan), never the fraction, so `amount` is the average
 * and a craft with no save consumes its ceil. Everything else in the per-craft figure stays as the calculator has it.
 * The material mode setting (`actions_artisanMaterialMode`) does not gate this: the calculator never reads it, so the
 * profit shown is the average in every mode.
 * Each input's save is taken as independent of the others'. One input is named only when its save alone decides the
 * craft: saving it is enough, and saving every other reduced input together still loses.
 * @param {Object|null} profitData - From `profitCalculator.calculateProfit`
 * @returns {{loss: number, named: boolean, chance: number, units: number, itemHrid: string, itemName: string}|null}
 *   `loss` is what a craft with no save on any input loses. `named` says the dearest input decides it; `chance` is
 *   then that it is saved, and otherwise that nothing is. `units` is its count without a save
 */
export function artisanSwing(profitData) {
    // Under Invigoration the amounts are a mix of two outcomes, whose ceil is not either one's craft
    if (!profitData || profitData.outcomeRuns || !(profitData.profitPerAction > 0)) return null;
    const rows = profitData.materialCosts ?? [];
    if (profitData.hasMissingPrices || profitData.outputPriceMissing || craftProfitBound(profitData)) return null;
    if (rows.some((row) => row.missingPrice || row.estimatedPrice)) return null;

    // An upgrade item is not reduced by Artisan; a whole amount has nothing to save
    const swinging = rows
        .filter((row) => !row.isUpgradeItem)
        .map((row) => {
            const units = artisanPerCraftUnits(row.amount, 0, true);
            return { ...row, units, chance: units - row.amount };
        })
        .filter((row) => row.chance > 1e-9);
    const loss = swinging.reduce((left, row) => left - row.chance * row.askPrice, profitData.profitPerAction);
    if (!(loss < 0)) return null;

    const [dearest] = swinging
        .filter((row) => row.askPrice >= ARTISAN_SWING_UNIT_SHARE * profitData.totalMaterialCost)
        .sort((a, b) => b.askPrice - a.askPrice);
    if (!dearest) return null;
    const { units, itemHrid, itemName } = dearest;
    const others = swinging.filter((row) => row !== dearest);
    const named = loss + dearest.askPrice >= 0 && others.reduce((sum, row) => sum + row.askPrice, loss) < 0;
    const chance = named ? dearest.chance : swinging.reduce((none, row) => none * (1 - row.chance), 1);
    return { loss: -loss, named, chance, units, itemHrid, itemName };
}

/**
 * Whether the average is positive only thanks to bonus drops priced by estimate. A container counts whole when any of
 * its contents is estimated. Leaving drops out only lowers both figures, so the craft with no save still loses; the
 * drop revenue is taken before tax, which leaves out slightly more than the profit counted.
 * @param {Object} profitData - From `profitCalculator.calculateProfit`
 * @returns {boolean}
 */
function restsOnEstimatedDrops(profitData) {
    const estimatedRevenue = (profitData.bonusRevenue?.bonusDrops ?? [])
        .filter((drop) =>
            dataManager.getItemDetails(drop.itemHrid)?.isOpenable
                ? expectedValueCalculator.calculateExpectedValue(drop.itemHrid)?.estimatedCount > 0
                : getItemPriceInfo(drop.itemHrid, { context: 'profit', side: 'sell' }).estimated
        )
        .reduce((sum, drop) => sum + drop.revenuePerAction, 0);
    return estimatedRevenue > 0 && !(profitData.profitPerAction - estimatedRevenue > 0);
}

/**
 * The line under the craft profit for {@link artisanSwing}; none when the sale or a tea is priced off the value map,
 * or the gain rests on estimated bonus drops.
 * @param {Object} profitData - From `profitCalculator.calculateProfit`
 * @param {string} [size] - Extra style, for the compact view whose block is not already small
 * @returns {string} HTML, or ''
 */
function artisanSwingLine(profitData, size = '') {
    const swing = artisanSwing(profitData);
    if (!swing) return '';
    const estimated = (hrid, side) => getItemPriceInfo(hrid, { context: 'profit', side }).estimated;
    if (estimated(profitData.itemHrid, 'sell')) return '';
    if ((profitData.teaCosts ?? []).some((tea) => estimated(tea.itemHrid, 'buy'))) return '';
    if (restsOnEstimatedDrops(profitData)) return '';
    const percent = Math.min(99, Math.max(1, Math.round(swing.chance * 100)));
    const which = swing.units === 1 ? 'the' : 'one';
    const when = swing.named ? `unless Artisan saves ${which} ${swing.itemName}` : 'when Artisan saves nothing';
    return `<div style="color: ${config.COLOR_TOOLTIP_LOSS};${size}">Loses ${formatKMB(swing.loss)} a craft ${when} (${percent}% of crafts)</div>`;
}

/**
 * How a craft profit with an unpriced part reads: the calculator counts a material or tea nobody prices as no
 * cost and an unpriced output or bonus drop as no revenue, so the figure is a ceiling, a floor, or neither.
 * @param {Object|null} profitData - From `profitCalculator.calculateProfit`
 * @returns {{mark: string, note: string}|null} Null when every part is priced
 */
export function craftProfitBound(profitData) {
    if (!profitData) return null;
    const unpriced = (entries) => Array.isArray(entries) && entries.some((entry) => entry?.missingPrice);
    const costMissing = unpriced(profitData.materialCosts) || unpriced(profitData.teaCosts);
    const revenueMissing =
        (Boolean(profitData.outputPriceMissing) && !profitData.outputPriceEstimated) ||
        Boolean(profitData.bonusRevenue?.hasMissingPrices);
    if (costMissing && !revenueMissing) {
        return { mark: '≤ ', note: 'A material or tea has no price, so its cost is left out: a ceiling.' };
    }
    if (revenueMissing && !costMissing) {
        return { mark: '≥ ', note: 'An output or bonus drop has no price and counts as nothing: a floor.' };
    }
    if (costMissing || profitData.hasMissingPrices) {
        return { mark: '~ ', note: 'Some costs and some revenue have no price, so this is rough.' };
    }
    return null;
}

/**
 * Whether one saved loadout would actually equip a specific item stack —
 * equipment at a specific enhancement level, or a food/drink at any level.
 *
 * `useExactEnhancement: false` does not mean "any level of this item" — it
 * means the game equips the HIGHEST level of that item currently owned, no
 * matter what level `wearableMap`'s hash happens to record from whenever the
 * loadout was last saved (which can be stale by many enhancements). The stack
 * that is genuinely "in this loadout" is the one `resolveEnhancementLevel`
 * (shared with `loadout-snapshot.js`, which every other loadout-aware feature
 * already resolves through) says it would wear — the exact stored level when
 * the loadout is pinned, otherwise the highest level owned. A lower stack of
 * the same hrid is not a match either way.
 *
 * Food and drink slots (`foodItemHrids` / `drinkItemHrids`) are plain hrid
 * arrays with empty-string holes for unset slots and carry no enhancement
 * level at all, since consumables don't have one.
 *
 * @param {Object} loadout - One entry of `characterLoadoutMap` (carries
 *   `useExactEnhancement`, same field `resolveEnhancementLevel` reads)
 * @param {string} itemHrid - Item to look for
 * @param {number} enhancementLevel - The hovered stack's enhancement level
 * @param {Map<string, number>} owned - From `highestOwnedEnhancements`
 * @returns {boolean}
 */
export function loadoutSlotsItem(loadout, itemHrid, enhancementLevel, owned) {
    // An empty string is how these arrays spell an unset slot, never a real
    // item — matching it against itself would mark "nothing equipped here" as
    // if it were the item being asked about.
    if (!itemHrid) return false;
    if ((loadout.foodItemHrids || []).includes(itemHrid)) return true;
    if ((loadout.drinkItemHrids || []).includes(itemHrid)) return true;

    for (const [locationHrid, hash] of Object.entries(loadout.wearableMap || {})) {
        const parsed = parseWearable(locationHrid, hash);
        if (!parsed || parsed.itemHrid !== itemHrid) continue;
        if (resolveEnhancementLevel(loadout, parsed, owned) === enhancementLevel) return true;
    }
    return false;
}

/**
 * Which saved loadouts an item stack is slotted in, and whether the character
 * has any saved loadouts at all.
 *
 * The second part is the whole reason this returns an object instead of just
 * the array: an item matching nothing must read differently depending on
 * whether there was anything for it to match. "Not in any saved loadout" is an
 * answer about the item; an empty/missing map is a character with nothing
 * saved yet, and showing the first line for that would report knowledge this
 * does not have.
 *
 * @param {Object|undefined|null} loadoutMap - `characterData.characterLoadoutMap`
 * @param {string} itemHrid - Item to look for
 * @param {number} enhancementLevel - The hovered stack's enhancement level
 * @param {Map<string, number>} owned - From `highestOwnedEnhancements`
 * @param {Set<string>} [skip] - Loadout ids named elsewhere in the tooltip, left out of `loadouts`
 * @returns {{hasLoadouts: boolean, loadouts: string[]}}
 */
export function loadoutsContainingItem(loadoutMap, itemHrid, enhancementLevel, owned, skip = new Set()) {
    const named = Object.entries(loadoutMap || {}).filter(([, loadout]) => loadout?.name);
    const loadouts = named
        .filter(([id, loadout]) => !skip.has(id) && loadoutSlotsItem(loadout, itemHrid, enhancementLevel, owned))
        .map(([, loadout]) => loadout.name);
    return { hasLoadouts: named.length > 0, loadouts };
}

/**
 * Cost of one craft action of an item under the best buy-or-craft plan, from the crafting planner
 * (reached through the actions bundle's global; null when it is not there).
 * A planner leg that nothing could price carries an infinite cost, so a tree with one is a partial
 * bill: the figure is then the sum of what could be priced and `partial` is set. 0 is never a price.
 * The planner's cost per unit shares Gourmet's free copies; one action's bill does not, so the item's own share is
 * put back. A crafted sub-material keeps its share, and `gourmet` says so.
 * @param {Object} profitData - Profit calculation data (itemHrid, outputAmount)
 * @param {'ask'|'bid'} mode - Pricing side
 * @returns {{cost: number, partial: boolean, gourmet: boolean}|null} Coins per action, or null with no planner or on error
 */
function craftPlanPerAction(profitData, mode) {
    const planner = craftingPlanCalculator()?.computeBestCraftingPlan;
    if (!planner) return null;
    try {
        const plan = planner(
            profitData.itemHrid,
            1,
            mode,
            new Set(),
            new Map(),
            0,
            undefined,
            config.getSetting('actionPanel_craftingPlanBuyIntermediates'),
            true,
            0,
            config.getSetting('actionPanel_craftingPlanNoProcessing')
        );
        // The root is forced to craft, but the planner's no-processing branch buys a processing
        // output anyway: its price is then a purchase, not a craft cost
        if (!plan || plan.strategy !== 'craft') return null;
        const outputAmount =
            (profitData.outputAmount > 0 ? profitData.outputAmount : 1) * (1 + (plan.gourmetBonus || 0));
        const gourmet = (plan.children || []).some((child) => child.strategy === 'craft' && child.gourmetCounted);
        if (Number.isFinite(plan.unitCost)) return { cost: plan.unitCost * outputAmount, partial: false, gourmet };

        // Sum the priced legs; an unpriced buy leg adds nothing and marks the bill partial. The sum is
        // built the way the planner builds `unitCost`: a crafted node's cost per unit is its inputs'
        // per-unit costs times the average (Artisan-reduced, unrounded) count one craft uses, over the
        // units one craft yields, Gourmet's free copies included. A priced node contributes its own `unitCost`. Reading a priced leg's
        // `totalCost` instead would bill it at the whole-unit quantity the plan buys, which the
        // complete bill never does, so the floor could exceed the cost it is a floor of.
        const walk = (node) => {
            if (Number.isFinite(node.unitCost)) return node.unitCost;
            if (node.strategy !== 'craft') return 0;
            const yieldPerAction = node.outputCount > 0 ? node.outputCount : 1;
            const quantity = node.quantity > 0 ? node.quantity : 1;
            const actions = node.actionsNeeded > 0 ? node.actionsNeeded : Math.ceil(quantity / yieldPerAction);
            const perAction = (node.children || []).reduce((sum, child) => {
                const meta = child.craftInputMeta;
                let used;
                if (meta && meta.countPerAction > 0) used = meta.countPerAction * (1 - (meta.artisanBonus || 0));
                else if (child.isUpgradeItem) used = 1;
                else used = child.quantity > 0 ? child.quantity / actions : 1;
                return sum + walk(child) * used;
            }, 0);
            return perAction / (yieldPerAction * (1 + (node.gourmetBonus || 0)));
        };
        return { cost: walk(plan) * outputAmount, partial: true, gourmet };
    } catch (error) {
        console.error('[TooltipPrices] The crafting planner failed:', error);
        return null;
    }
}

class TooltipPrices {
    constructor() {
        this.unregisterObserver = null;
        this.isActive = false;
        this.isInitialized = false;
        this.itemNameToHridCache = null; // Lazy-loaded reverse lookup cache
        this.itemNameToHridCacheSource = null; // Track source for invalidation
    }

    /**
     * Whether the feature registry should start this feature. True when any
     * tooltip section is enabled — not just prices/pin-to-top — so the registry
     * doesn't skip the feature (and never call initialize) for someone running
     * only profit, expected value, or the enhancement sections.
     * @returns {boolean}
     */
    shouldEnable() {
        return anyTooltipFeatureEnabled();
    }

    /**
     * Initialize the tooltip prices feature
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!anyTooltipFeatureEnabled()) {
            return;
        }

        this.isInitialized = true;

        // Every section except pin-to-top, ability-book status and loadout marks
        // reads market prices (prices, profit, expected value, enhancement costs,
        // gathering value), so load market data unless those three are the only
        // things on. Loadout marks reads characterLoadoutMap, not the market.
        const needsMarketData = TOOLTIP_FEATURE_SETTINGS.filter(
            (id) =>
                id !== 'itemTooltip_pinTop' && id !== 'itemTooltip_abilityStatus' && id !== 'itemTooltip_loadoutMarks'
        ).some((id) => config.getSetting(id));

        if (needsMarketData && !marketAPI.isLoaded()) {
            // Not forced: the entrypoint starts the startup fetch as soon as the
            // character arrives, so this joins that in-flight load (or reads the
            // 15-minute cache) instead of queuing a second network round trip
            await marketAPI.fetch();
        }

        // Add CSS to prevent tooltip cutoff
        this.addTooltipStyles();

        // Make the "Yours / Pro" chip on enhancement sections clickable (and P-pressable)
        installEnhancementSourceToggle();

        // The "Keep for self-use" chip, clickable and K-pressable. Inert while no chip is on
        // screen, and K does nothing while the chip setting is off.
        installKeepToggle(() => !!config.getSetting(KEEP_CHIP_SETTING));
        // The volume cap chip, clickable and V-pressable
        installVolumeCapKey((element) => this.handleTooltip(element));
        // Turned off with a tooltip open: the chip already drawn goes too, since a tooltip
        // already processed for its item is not redrawn on its own
        this.unwatchKeepChipSetting?.();
        this.unwatchKeepChipSetting =
            typeof config.onSettingChange === 'function'
                ? config.onSettingChange(KEEP_CHIP_SETTING, (value) => {
                      if (!value) {
                          for (const chip of document.querySelectorAll(`.${KEEP_SECTION_CLASS}`)) chip.remove();
                      }
                  })
                : null;
        // The mark meaning flips what a chip says; the valuations read it live on every hover
        // (their caches are keyed on it), so only the chips already on screen need relabeling
        this.unwatchMarkMeaning?.();
        this.unwatchMarkMeaning =
            typeof config.onSettingChange === 'function'
                ? config.onSettingChange(MARK_MEANING_SETTING, () => relabelKeepChips())
                : null;

        // Register with centralized DOM observer
        this.setupObserver();
    }

    /**
     * Add CSS styles to prevent tooltip cutoff
     *
     * CRITICAL: CSS alone is not enough! MUI uses JavaScript to position tooltips
     * with transform3d(), which can place them off-screen. We need both:
     * 1. CSS: Enables scrolling when tooltip is taller than viewport
     * 2. JavaScript: Repositions tooltip when it extends beyond viewport (see fixTooltipOverflow)
     */
    addTooltipStyles() {
        // Check if styles already exist (might be added by tooltip-consumables)
        if (document.getElementById('mwi-tooltip-fixes')) {
            return; // Already added
        }

        const css = `
            /* Ensure tooltip content is scrollable if too tall */
            .MuiTooltip-tooltip {
                max-height: calc(100vh - 20px) !important;
                overflow-y: auto !important;
            }

            /* Also target the popper container */
            .MuiTooltip-popper {
                max-height: 100vh !important;
            }

            /* Add subtle scrollbar styling */
            .MuiTooltip-tooltip::-webkit-scrollbar {
                width: 6px;
            }

            .MuiTooltip-tooltip::-webkit-scrollbar-track {
                background: rgba(0, 0, 0, 0.2);
            }

            .MuiTooltip-tooltip::-webkit-scrollbar-thumb {
                background: rgba(255, 255, 255, 0.3);
                border-radius: 3px;
            }

            .MuiTooltip-tooltip::-webkit-scrollbar-thumb:hover {
                background: rgba(255, 255, 255, 0.5);
            }
        `;

        dom.addStyles(css, 'mwi-tooltip-fixes');
    }

    /**
     * Set up observer to watch for tooltip elements
     */
    setupObserver() {
        // Subscribe to the shared tooltip observer, which classifies each
        // popper once and hands every tooltip feature the result
        tooltipObserver.subscribe('TooltipPrices', async (tooltipElement, eventType, info) => {
            if (eventType !== 'opened' || !info?.isTooltipPopper) return;
            const timed = info.isItemTooltip || info.isCollectionTooltip;
            // Each hover closes only its own trigger: a slower earlier tooltip must not consume a later one's
            const trigger = timed ? performanceMonitor.markTrigger('Item tooltip') : null;
            await performanceMonitor.traceAsync('Item tooltip', () => this.handleTooltip(tooltipElement, info));
            if (trigger) performanceMonitor.markDrawn('Item tooltip', trigger);
        });
        this.unregisterObserver = () => tooltipObserver.unsubscribe('TooltipPrices');

        this.isActive = true;
    }

    /**
     * Handle a tooltip element
     * @param {Element} tooltipElement - The tooltip popper element
     * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info] - Its classification
     *   (probed here when a caller has none)
     */
    async handleTooltip(tooltipElement, info = tooltipObserver.classify(tooltipElement)) {
        // Collection tooltip / regular item tooltip, as classified once on arrival
        const isCollectionTooltip = info.isCollectionTooltip;
        const isItemTooltip = info.isItemTooltip;

        // Drift canary: the popper carries item-tooltip (or collection-tooltip)
        // content, but the class this file keys everything on did not match — a
        // game rename of the name/content classes. Without this, every price,
        // profit and enhancement injection would just stop, with nothing said.
        if (
            !tooltipShapeWarned &&
            !isItemTooltip &&
            !isCollectionTooltip &&
            tooltipElement.querySelector('[class*="ItemTooltipText_"], [class*="Collection_tooltip"]')
        ) {
            tooltipShapeWarned = true;
            console.warn(
                '[TooltipPrices] A game tooltip rendered content this script no longer recognizes — ' +
                    'the game may have renamed its tooltip classes. Price/profit tooltip injections ' +
                    'are likely broken until the selectors are updated.'
            );
        }

        // Hovering an ability itself (in a loadout / ability slot / another
        // player's profile), not its book item: the game's tooltip shows level
        // and description but not what that level cost. Add a "Fresh to Lv" line,
        // priced at the level the tooltip shows — so on another player's profile
        // it uses THEIR level, not yours. The ability tooltip is text-only, so it
        // is identified by its container class and the name it prints. Opt-in via
        // its own setting, independent of the item-price gates below.
        const abilityTooltip = info.abilityTooltip;
        if (
            !isCollectionTooltip &&
            !isItemTooltip &&
            abilityTooltip &&
            config.getSetting('itemTooltip_abilityFreshCost')
        ) {
            const abilityName = abilityTooltip.querySelector('[class*="Ability_name"]')?.textContent?.trim();
            const abilityHrid = this.abilityHridFromName(abilityName);
            if (abilityHrid) {
                this.injectAbilityFreshCost(tooltipElement, abilityTooltip, abilityHrid);
            }
            return;
        }

        // Skip if no tooltip features are enabled
        if (!anyTooltipFeatureEnabled()) {
            return;
        }

        if (!isCollectionTooltip && !isItemTooltip) {
            return; // Not a tooltip we can enhance
        }

        // Suppress item tooltip when hovering items in the enhance item selector
        if (
            isItemTooltip &&
            config.getSetting('itemTooltip_hideInEnhanceSelector') &&
            document.querySelector('[class*="EnhancingPanel_enhancingPanel"]') &&
            document.querySelector('[class*="ItemSelector_itemList"]')
        ) {
            tooltipElement.style.display = 'none';
            return;
        }

        // Apply pin-to-top positioning only to item/collection tooltips
        if (config.getSetting('itemTooltip_pinTop')) {
            dom.fixTooltipOverflow(tooltipElement, { forceTop: true });
        }

        // Skip all injection if no injecting feature is enabled. Pin-to-top is
        // excluded here — it was already applied just above and draws nothing —
        // so a pin-only tooltip still short-circuits before the name lookup.
        const anyInjectingFeature = TOOLTIP_FEATURE_SETTINGS.filter((id) => id !== 'itemTooltip_pinTop').some((id) =>
            config.getSetting(id)
        );
        if (!anyInjectingFeature) {
            return;
        }

        // Extract item name from appropriate element
        let itemName;
        if (isCollectionTooltip) {
            const collectionNameElement = info.collectionNameEl;
            if (!collectionNameElement) {
                return; // No name element in collection tooltip
            }
            itemName = collectionNameElement.textContent.trim();
        } else {
            itemName = info.itemName;
            // A level read off the hovered loadout slot is not in the name: key on it too, so a popper
            // reused for the same item at another level is reprocessed
            if (info.levelSource === 'loadout') itemName = `${itemName} +${info.enhancementLevel}`;
        }

        // A loadout slot's level is not in the game's lines (name, stats, Market Price): set them to it, or put back
        // the game's own when this pass is not a loadout one. Before the guard below so a repeat pass keeps them.
        if (isItemTooltip && !isCollectionTooltip) {
            applyLoadoutLevelToGameLines(
                tooltipElement,
                info,
                info.itemHrid && dataManager.getItemDetails(info.itemHrid)
                    ? info.itemHrid
                    : this.extractItemHridFromName(info.itemName)
            );
        }

        // Guard against duplicate processing for the same item.
        // Use the full item name (includes enhancement suffix e.g. "+3") as the key so
        // that switching to a different item — or a different enhancement level of the same
        // item — clears stale injected content and re-processes.
        // The scrolls the tiles assume and the sell-tax toggle are part of the key: the profit figures differ with them
        const scrollSignature = `${tooltipScrollSignature(info.itemHrid)}|tax:${config.getSetting('profitCalc_excludeSellTax') ? 'off' : 'on'}|${volumeCapMode()}`;
        if (
            tooltipElement.dataset.pricesProcessedItem === itemName &&
            (tooltipElement.dataset.pricesProcessedScrolls ?? '') === scrollSignature
        ) {
            return;
        }

        // Item changed (or first visit) — remove any previously injected elements so
        // stale data from the previous item doesn't bleed through.
        if (tooltipElement.dataset.pricesProcessedItem) {
            // Kept through a redraw of the same item, so V still finds it while the sections are out
            if (tooltipElement.dataset.pricesProcessedItem !== itemName) {
                tooltipElement.querySelector('.mwi-volume-cap-chip')?.remove();
            }
            // A collection tooltip's sections are drawn into its own content block, the rest (and the enhancement
            // sections of any tooltip) into the item text block: both are cleared
            const blocks = [
                tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]'),
                tooltipElement.querySelector('[class*="Collection_tooltipContent"]'),
            ].filter(Boolean);
            const staleSelectors = [
                '.market-price-injected',
                '.market-profit-injected',
                '.market-ev-injected',
                '.market-scroll-duration-injected',
                '.market-gathering-injected',
                '.market-multi-action-injected',
                `.${INSTEAD_SECTION_CLASS}`,
                `.${SELLING_SECTION_CLASS}`,
                `.${CRAFT_SECTION_CLASS}`,
                '.market-enhancement-injected',
                '.mwi-enhancement-milestones',
                '.mwi-ability-status',
                '.mwi-loadout-marks',
                `.${KEEP_SECTION_CLASS}`,
            ];
            for (const block of blocks) {
                for (const sel of staleSelectors) {
                    block.querySelector(sel)?.remove();
                }
            }
        }

        tooltipElement.dataset.pricesProcessedItem = itemName;
        tooltipElement.dataset.pricesProcessedScrolls = scrollSignature;

        // The sprite or item link first: a translated client's displayed name does not match
        // the item data's English name. The name is the fallback for tooltips that carry neither
        const spriteHrid = info.itemHrid && dataManager.getItemDetails(info.itemHrid) ? info.itemHrid : null;
        const itemHrid = spriteHrid || this.extractItemHridFromName(itemName);

        if (!itemHrid) {
            return;
        }

        // Get item details
        const itemDetails = dataManager.getItemDetails(itemHrid);

        if (!itemDetails) {
            return;
        }

        // The keep mark the self-use lines read, on the tooltip of anything alchemy can yield —
        // drawn last, and in the container branch too, which returns early: an Artisan's Crate
        // is a bonus drop.
        const showKeepChip =
            isItemTooltip &&
            !isCollectionTooltip &&
            !(info.enhancementLevel > 0) &&
            config.getSetting(KEEP_CHIP_SETTING) &&
            // Not the selling line: it sells every output, so a K mark changes nothing there
            (config.getSetting('itemTooltip_selfUseAlchemy') || config.getSetting(INSTEAD_SETTING)) &&
            selfUseWanted.isAlchemyOutput(itemHrid);

        // A stack of scrolls: how long the whole stack lasts if every one is opened. Sits with the
        // expected-value setting, the tooltip setting that already covers opened items. Drawn before
        // the container branch below, which returns early.
        if (isItemTooltip && !isCollectionTooltip && config.getSetting('itemTooltip_expectedValue')) {
            this.injectScrollDuration(tooltipElement, itemHrid);
        }

        // Check if this is an openable container first (they have no market price)
        if (itemDetails.isOpenable && config.getSetting('itemTooltip_expectedValue')) {
            const rawEv = expectedValueCalculator.calculateExpectedValue(itemHrid);
            // A chest with a content priced only from the game's value map shows the real-priced contents alone,
            // the figure net worth and the inventory badge show, marked as a floor
            const chest = rawEv
                ? describeChestValue(rawEv, () => expectedValueCalculator.calculateFirmContainerValue(itemHrid))
                : null;
            const evData =
                chest?.minimum && rawEv.estimatedCount > 0
                    ? { ...rawEv, expectedValue: chest.value, floor: true }
                    : rawEv;
            if (evData) {
                // Compute chest key deduction for dungeon chests
                let keyPrice = 0;
                let keyEstimated = false;
                const chestKeyHrid = DUNGEON_CHEST_CHEST_KEYS[itemHrid];
                if (chestKeyHrid) {
                    const keyDetails = dataManager.getItemDetails(chestKeyHrid);
                    // null stays null: a key nobody can price is not a free one, and the display says so
                    ({ unitCost: keyPrice, estimated: keyEstimated } = getKeyCostInfo(chestKeyHrid));
                    this.injectExpectedValueDisplay(
                        tooltipElement,
                        evData,
                        isCollectionTooltip,
                        keyPrice,
                        keyDetails?.name,
                        keyEstimated
                    );
                } else {
                    this.injectExpectedValueDisplay(tooltipElement, evData, isCollectionTooltip);
                }
            }
            if (showKeepChip) await this.injectKeepChip(tooltipElement, itemHrid, itemName);
            // Fix tooltip overflow before returning
            dom.fixTooltipOverflow(tooltipElement, { forceTop: config.getSetting('itemTooltip_pinTop') });
            return; // Skip price/profit display for containers
        }

        // Only check enhancement level for regular item tooltips (not collection tooltips)
        let enhancementLevel = 0;
        if (isItemTooltip && !isCollectionTooltip) {
            enhancementLevel = info.enhancementLevel;
        }

        // The pointer may move to another item while an await below is pending: a reused popper is then
        // reprocessed for that item, and this pass must not draw its figures into the new item's tooltip
        const isStale = () =>
            tooltipElement.dataset.pricesProcessedItem !== itemName ||
            tooltipElement.dataset.pricesProcessedScrolls !== scrollSignature;

        // Get market price for the specific enhancement level (0 for base items, 1-20 for enhanced)
        const price = getItemPrices(itemHrid, enhancementLevel);

        // Inject price display only if we have market data and prices are enabled
        if (config.getSetting('itemTooltip_prices') && price && (price.ask > 0 || price.bid > 0)) {
            // Get item amount from tooltip (for stacks)
            const amount = this.extractItemAmount(tooltipElement);
            const artisanAmount = this._getArtisanAdjustedAmount(tooltipElement, amount);
            this.injectPriceDisplay(tooltipElement, price, amount, isCollectionTooltip, artisanAmount, itemHrid);
        }

        // Always show detailed craft profit if enabled
        // Kept for the self-use alchemy lines, whose own-use cost reads the same figure
        let craftProfitData;
        if (config.getSetting('itemTooltip_profit') && enhancementLevel === 0) {
            // Original single-action craft profit display
            // Only run for base items (enhancementLevel = 0), not enhanced items
            // Enhanced items show their cost in the enhancement path section instead
            // With the tiles' simulated scrolls when they apply to this item's action
            const { profitData, realProfitData, simulated } = await calculateTooltipCraftProfit(itemHrid);
            // Self-use alchemy values a real bench, so it reads the figure with no scroll assumed
            craftProfitData = realProfitData ?? null;
            if (isStale()) return;
            // A held upgrade item is not crafted first, so the held-materials line reads a figure
            // without the upgrade item's crafting time in it
            let heldBasis = profitData;
            if (profitData?.upgradeChainCrafted && config.getSetting(HELD_CRAFT_SETTING) && !isIronCowCharacter()) {
                heldBasis = (await calculateTooltipCraftProfit(itemHrid, { upgradeItemOwned: true })).profitData;
                if (isStale()) return;
            }
            if (profitData) {
                this.injectProfitDisplay(tooltipElement, profitData, isCollectionTooltip, simulated, heldBasis);
            }
        }

        // Optionally show alternative alchemy actions below craft profit. The
        // self-use lines live in the same block but have their own switch, so
        // either one on draws it.
        if (config.getSetting('itemTooltip_multiActionProfit') || config.getSetting('itemTooltip_selfUseAlchemy')) {
            // Multi-action profit display (alchemy actions only - craft shown above)
            await this.injectMultiActionProfitDisplay(tooltipElement, itemHrid, enhancementLevel, isCollectionTooltip, {
                craftProfitData,
                isStale,
            });
            if (isStale()) return;
        }

        // The cheapest alchemy route to this item, when one beats buying it
        if (
            config.getSetting(INSTEAD_SETTING) &&
            !isIronCowCharacter() &&
            enhancementLevel === 0 &&
            !isCollectionTooltip
        ) {
            await this.injectInsteadOfBuyingDisplay(tooltipElement, itemHrid, itemName);
            // Its keep-list read can outlast the hover: nothing below may draw this item into another's tooltip
            if (isStale()) return;
        }

        // The alchemy routes that pay more than selling the unit you hold
        if (
            config.getSetting(SELLING_SETTING) &&
            !isIronCowCharacter() &&
            enhancementLevel === 0 &&
            !isCollectionTooltip
        ) {
            await this.injectInsteadOfSellingDisplay(tooltipElement, itemHrid, itemName);
            // Not awaited: the recipes are costed in the background and drawn when they are known
            if (config.getSetting(CRAFT_SELLING_SETTING))
                this.injectCraftInsteadOfSellingDisplay(tooltipElement, itemHrid, itemName);
        }

        // Check for gathering sources (Foraging, Woodcutting, Milking)
        if (config.getSetting('itemTooltip_gathering') && enhancementLevel === 0) {
            const gatheringData = await this.findGatheringSources(itemHrid);
            if (isStale()) return;
            if (gatheringData && (gatheringData.soloActions.length > 0 || gatheringData.zoneActions.length > 0)) {
                this.injectGatheringDisplay(tooltipElement, gatheringData, isCollectionTooltip);
            }
        }

        // Check if this is an ability book and show ability status
        if (config.getSetting('itemTooltip_abilityStatus') && itemDetails.abilityBookDetail && enhancementLevel === 0) {
            const abilityStatus = this.getAbilityStatus(itemHrid);
            if (abilityStatus) {
                this.injectAbilityStatusDisplay(tooltipElement, abilityStatus, isCollectionTooltip);
            }
        }

        // Which saved loadouts this item is slotted in — equipment (at this
        // enhancement level) or a food/drink. Only items that could ever be in
        // a loadout are checked, both to keep noise off plain materials'
        // tooltips and because a loadout has nowhere else to put anything else.
        if (
            (config.getSetting('itemTooltip_loadoutMarks') || trialLineWanted()) &&
            (itemDetails.equipmentDetail || itemDetails.consumableDetail)
        ) {
            const loadoutMarks = this.getLoadoutMarks(itemHrid, enhancementLevel);
            if (loadoutMarks) {
                this.injectLoadoutMarksDisplay(tooltipElement, loadoutMarks, isCollectionTooltip);
            }
        }

        // Show enhancement milestones for unenhanced equipment items
        if (enhancementLevel === 0 && config.getSetting('itemTooltip_enhancementMilestones')) {
            // Whose stats these are — the character's, or the pro kit the chip lets you
            // compare against — is decided in one place so tooltip and chip cannot disagree
            const enhancementConfig = enhancementParamsFor('tooltip', itemHrid);
            if (enhancementConfig) {
                const milestonesHTML = buildEnhancementMilestonesHTML(itemHrid, enhancementConfig);
                if (milestonesHTML) {
                    const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
                    if (tooltipText && !tooltipText.querySelector('.mwi-enhancement-milestones')) {
                        const div = dom.createStyledDiv(
                            { color: config.COLOR_TOOLTIP_INFO },
                            '',
                            'mwi-enhancement-milestones'
                        );
                        div.innerHTML = milestonesHTML;
                        tooltipText.appendChild(div);
                    }
                }
            }
        }

        // Show enhancement path for enhanced items (1-20)
        if (enhancementLevel > 0 && config.getSetting('itemTooltip_enhancementPath')) {
            // Untradeable items are always quoted from your own stats; everything else follows
            // the source chip on the section header
            const enhancementConfig = enhancementParamsFor('tooltip', itemHrid);
            if (enhancementConfig) {
                // Calculate optimal enhancement path
                const enhancementData = calculateEnhancementPath(itemHrid, enhancementLevel, enhancementConfig, {
                    priceContext: 'ask',
                });

                if (enhancementData) {
                    // Inject enhancement analysis into tooltip
                    this.injectEnhancementDisplay(tooltipElement, enhancementData);
                }
            }
        }

        if (showKeepChip) await this.injectKeepChip(tooltipElement, itemHrid, itemName);
        if (!isStale()) addVolumeCapChip(tooltipElement);

        // Fix tooltip overflow (ensure it stays in viewport)
        dom.fixTooltipOverflow(tooltipElement, { forceTop: config.getSetting('itemTooltip_pinTop') });
    }

    /**
     * The "Instead of buying" lines: the best alchemy routes to this item that beat its ask.
     * When sources exist but none beat the ask, one dim line says so; an item with no source, no real ask
     * or no source that could be costed draws nothing.
     *
     * An item with many alchemy sources is worked out in the background rather than on the
     * hover: its section is placed now, empty and hidden, so the line keeps its place among
     * the others, and filled when the routes are known — unless the tooltip has moved on.
     * @param {Element} tooltipElement
     * @param {string} itemHrid
     * @param {string} itemName - The name this tooltip was processed for
     * @returns {Promise<void>}
     */
    async injectInsteadOfBuyingDisplay(tooltipElement, itemHrid, itemName) {
        try {
            const wanted = await selfUseWanted.getSet();
            // The pointer may have moved to another item during the read
            if (tooltipElement.dataset.pricesProcessedItem !== itemName) return;
            const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
            if (!tooltipText || tooltipText.querySelector(`.${INSTEAD_SECTION_CLASS}`)) return;
            const found = liveAlternatives(itemHrid, wanted);
            if (found.pending) {
                const placeholder = dom.createStyledDiv(
                    { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
                    '',
                    INSTEAD_SECTION_CLASS
                );
                placeholder.style.display = 'none';
                tooltipText.appendChild(placeholder);
                // Not awaited: the rest of the tooltip draws without waiting for the routes
                this.fillInsteadLater(tooltipElement, placeholder, itemHrid, itemName, wanted);
                return;
            }
            if (!found.alternatives.length && !found.noCheaperRoute) return;
            const div = dom.createStyledDiv(
                { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
                '',
                INSTEAD_SECTION_CLASS
            );
            div.innerHTML = found.alternatives.length
                ? this.buildInsteadOfBuyingHTML(found.targetAsk, found.alternatives, itemHrid)
                : this.buildNoCheaperRouteHTML(found.noRouteUncertain, itemHrid);
            tooltipText.appendChild(div);
        } catch (error) {
            console.error('[TooltipPrices] Instead-of-buying lines failed:', error);
        }
    }

    /**
     * Fill a placed "Instead of buying" section once its routes are worked out.
     * @param {Element} tooltipElement
     * @param {Element} section - The hidden section placed on the hover
     * @param {string} itemHrid
     * @param {string} itemName - The name this tooltip was processed for
     * @param {Set<string>} wanted - The keep list the lookup was made with
     * @returns {Promise<void>}
     */
    async fillInsteadLater(tooltipElement, section, itemHrid, itemName, wanted) {
        try {
            const { targetAsk, alternatives, noCheaperRoute, noRouteUncertain } = await settleAlternatives(
                itemHrid,
                wanted
            );
            // A stale section is removed when the tooltip moves to another item
            if (!section.isConnected || tooltipElement.dataset.pricesProcessedItem !== itemName) return;
            if (!alternatives.length && !noCheaperRoute) {
                section.remove();
                return;
            }
            section.innerHTML = alternatives.length
                ? this.buildInsteadOfBuyingHTML(targetAsk, alternatives, itemHrid)
                : this.buildNoCheaperRouteHTML(noRouteUncertain, itemHrid);
            section.style.display = '';
            dom.fixTooltipOverflow(tooltipElement, { forceTop: config.getSetting('itemTooltip_pinTop') });
        } catch (error) {
            console.error('[TooltipPrices] Instead-of-buying lines failed:', error);
        }
    }

    /**
     * The dim line for an item that has alchemy sources, none of which beat its price on the
     * player's buy side (the ask, bid or bid +1, as the routes were compared).
     * @param {boolean} [uncertain] - A losing route had an unpriced output, so pricing it could change the answer
     * @param {string} [itemHrid] - The hovered item, for the pointer to the dictionary calculator
     * @returns {string}
     */
    buildNoCheaperRouteHTML(uncertain = false, itemHrid = '') {
        return (
            '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">' +
            sectionHeading('Instead of buying:') +
            `<div style="color: ${config.COLOR_TOOLTIP_LOSS};" title="${escapeAttribute(insteadTitle())}">` +
            `• No alchemy route beats the ${buySideWord()}${uncertain ? ' (some outputs unpriced)' : ''}</div>` +
            `${calculatorHintHTML(itemHrid)}</div></div>`
        );
    }

    /**
     * The "Instead of buying" section's contents.
     * @param {number} targetAsk
     * @param {Array<Object>} alternatives - From `liveAlternatives`, cheapest first and rarely sold sources last;
     *   one with `supply` has its hourly figures cut or dropped
     * @param {string} [itemHrid] - The hovered item, for the pointer to the dictionary calculator
     * @returns {string}
     */
    buildInsteadOfBuyingHTML(targetAsk, alternatives, itemHrid = '') {
        if (!alternatives.length) return '';
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
        let html =
            '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">' +
            sectionHeading('Instead of buying:');
        for (const alt of alternatives) {
            const verb = ['decompose', 'coinify'].includes(alt.actionType) ? alt.actionType : 'transmute';
            const atLeast = alt.partlyUnpriced ? '≥' : '';
            const mode = config.getSettingValue(INSTEAD_HEADLINE_SETTING, 'perHour');
            // A rarely sold source has no hourly figures; a supply-limited one has them cut to the supply
            const pace = alt.supply?.pace ?? 1;
            const hasRate =
                !alt.supply?.rare &&
                alt.savingPerHour !== null &&
                alt.savingPerHour !== undefined &&
                alt.secondsPerUnit > 0;
            const units = hasRate ? formatInsteadUnitsPerHour((pace * 3600) / alt.secondsPerUnit) : '';
            const savingPerHour = hasRate ? alt.savingPerHour * pace : null;
            const overRate = alt.timeCostPerUnit > 0;
            // The plain hourly figure: the same route before the time value is taken off
            const grossPerHour = hasRate
                ? (pace * (alt.saving + alt.timeCostPerUnit) * 3600) / alt.secondsPerUnit
                : null;
            const mark = (figure, value) => {
                const color = value < 0 ? config.COLOR_TOOLTIP_LOSS : config.COLOR_TOOLTIP_PROFIT;
                return `<span style="color: ${color}; font-weight: bold;">${figure}</span>`;
            };
            const perUnitText = `${atLeast}${formatKMB(alt.saving)}/unit`;
            const overRateText = `${atLeast || (overRate ? '+' : '')}${formatKMB(savingPerHour)}/hr${
                overRate ? ' over your gold rate' : ''
            }`;
            // The hourly rate leads every line, the other figures follow in the brackets

            let headline;
            const extra = [];
            const detail = [`saves ${perUnitText}`];
            if (hasRate) detail.push(`~${units} units/hr`);
            if (hasRate && mode === 'perUnit') {
                // The per-unit saving leads; the hourly figures move into the brackets
                headline = mark(`saves ${perUnitText}`, alt.saving);
                detail.length = 0;
                detail.push(overRateText, `~${units} units/hr`);
                if (overRate) extra.push(`${atLeast}${formatKMB(grossPerHour)}/hr before time value`);
            } else if (hasRate && mode === 'grossPerHour') {
                headline = mark(`${atLeast}${formatKMB(grossPerHour)}/hr`, grossPerHour);
                if (overRate) {
                    detail.push(`${atLeast || '+'}${formatKMB(savingPerHour)}/hr over your gold rate`);
                    extra.push(`${atLeast}${formatKMB(grossPerHour)}/hr before time value`);
                }
            } else if (hasRate) {
                headline = mark(overRateText, savingPerHour);
                if (overRate) extra.push(`${atLeast}${formatKMB(grossPerHour)}/hr before time value`);
            } else {
                headline = mark(`saves ${perUnitText}`, alt.saving);
                detail.shift();
            }
            // By-products worth more than the input make the route pay to run: say gain, not a minus sign.
            // An unpriced output makes the cost an upper bound, so the gain is a lower bound
            const costText =
                alt.costPerUnit < 0
                    ? `gains ${atLeast}${formatKMB(-alt.costPerUnit)}/unit`
                    : `${alt.partlyUnpriced ? '≤' : ''}${formatKMB(alt.costPerUnit)}/unit`;
            const parts = [`${costText} vs ${formatKMB(targetAsk)} ${buySideWord()}`, ...extra];
            if (alt.timeCostPerUnit > 0) parts.push(`+${formatKMB(alt.timeCostPerUnit)} time`);
            // Under 10 s one decimal, so a 0.3 s unit does not read "0s"; from 10 s on the usual format
            const perUnit =
                alt.secondsPerUnit > 0 && alt.secondsPerUnit < 9.95
                    ? `${alt.secondsPerUnit.toFixed(1)}s`
                    : timeReadable(alt.secondsPerUnit);
            parts.push(`${perUnit}/unit`);
            // Making it to sell rather than to use: the bid after tax against the same cost and time
            if (alt.sellingPerUnit !== null && alt.sellingPerUnit !== undefined) {
                parts.push(`selling instead: ${atLeast}${formatKMB(alt.sellingPerUnit)}/unit`);
            }
            if (alt.kept.length > 0) {
                // Kept outputs are valued at their ask; K flips them, whichever way the marks are read
                const hint = getMarkMeaning() === 'sell' ? 'K to sell' : 'K to unmark';
                parts.push(`counts ${alt.kept.map(nameOf).join(', ')} at ${buySideWord()} (${hint})`);
            }
            // The working lives in the hover text, not on a second line; the one caveat that changes whether
            // the figure can be trusted stays visible, short, next to the headline
            const missing = unpricedNote(alt.unpriced, nameOf, isCrate);
            if (missing) parts.push(missing);
            if (alt.supply) parts.push(alt.supply.detail);
            const hover = escapeAttribute(`${insteadTitle()}\n${parts.join(' · ')}`);
            const caveats = [alt.supply?.label, alt.partlyUnpriced ? 'an output unpriced' : ''].filter(Boolean);
            const caveat = caveats.length
                ? `<span style="opacity: 0.7; font-size: 0.9em;"> (${caveats.join(', ')})</span>`
                : '';
            // The whole line carries the answer's color, so it reads at a glance: green when the route saves
            const lineColor = alt.saving < 0 ? config.COLOR_TOOLTIP_LOSS : config.COLOR_TOOLTIP_PROFIT;
            html += `<div style="color: ${lineColor};" title="${hover}">`;
            const label = verb.charAt(0).toUpperCase() + verb.slice(1);
            const brackets = detail.length ? ` (${detail.join(', ')})` : '';
            html += `• ${label} ${nameOf(alt.sourceHrid)}: ${headline}${brackets}${caveat}`;
            html += '</div>';
        }
        html += `${calculatorHintHTML(itemHrid)}</div></div>`;
        return html;
    }

    /**
     * The "Instead of selling" lines: the alchemy actions that pay more for one unit you hold than selling
     * it does. Nothing is drawn without a real bid, an alchemy action, or a route that wins.
     * @param {Element} tooltipElement
     * @param {string} itemHrid
     * @param {string} itemName - The name this tooltip was processed for
     * @returns {Promise<void>}
     */
    async injectInsteadOfSellingDisplay(tooltipElement, itemHrid, _itemName) {
        try {
            const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
            if (!tooltipText || tooltipText.querySelector(`.${SELLING_SECTION_CLASS}`)) return;
            const { sellValue, routes, bestLoser } = liveSellRoutes(itemHrid);
            if (!routes.length && !bestLoser) return;
            // Under an "Instead of buying" section the rule above it already divides the tooltip
            const divided = !tooltipText.querySelector(`.${INSTEAD_SECTION_CLASS}`);
            const div = dom.createStyledDiv(
                { color: config.COLOR_TOOLTIP_INFO, marginTop: divided ? '8px' : '2px' },
                '',
                SELLING_SECTION_CLASS
            );
            const sameCharacter = characterGuard();
            div.innerHTML = this.buildInsteadOfSellingHTML(sellValue, routes, divided, bestLoser, itemHrid);
            tooltipText.appendChild(div);
            const figures = routes.map((route) => ({ result: route.result }));
            this.warmVolumes(tooltipElement, div, volumeItemsOf(figures), () => {
                const drawn = document.createElement('div');
                drawn.innerHTML = this.buildInsteadOfSellingHTML(
                    sellValue,
                    routes,
                    divided,
                    bestLoser,
                    itemHrid,
                    sameCharacter
                );
                // Only the alchemy lines: the craft lines added since stay where they are
                for (const line of drawn.querySelectorAll('[data-selling-action]')) {
                    div.querySelector(`[data-selling-action="${line.dataset.sellingAction}"]`)?.replaceWith(line);
                }
            });
        } catch (error) {
            console.error('[TooltipPrices] Instead-of-selling lines failed:', error);
        }
    }

    /**
     * The "Instead of selling" section's contents: one headline per winning action, the working in its hover text.
     * @param {number} sellValue - The unit's bid after tax
     * @param {Array<Object>} routes - From `liveSellRoutes`, best margin first
     * @param {boolean} [divided=true] - Draw the rule above the first line
     * @param {Object|null} [bestLoser] - With no winning route, the best action that lost to selling
     * @param {string|null} [itemHrid] - The item sold, whose copies beyond your own are charged at the buy price
     * @param {() => boolean} [sameCharacter] - False once another character is loaded: no usual-price note then
     * @returns {string}
     */
    buildInsteadOfSellingHTML(
        sellValue,
        routes,
        divided = true,
        bestLoser = null,
        itemHrid = null,
        sameCharacter = () => true
    ) {
        if (!routes.length && !bestLoser) return '';
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
        let html =
            (divided ? '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">' : '<div>') +
            sectionHeading('Instead of selling:');
        for (const route of routes) {
            // Per hour of alchemy, like the "Instead of buying" figure: over the gold rate when one is charged
            const fullGain = route.secondsPerUnit > 0 ? (route.margin * 3600) / route.secondsPerUnit : null;
            // Copies beyond your own at the buy price, held to what can be had of the item and what the outputs sell
            const bounded =
                fullGain > 0
                    ? boundSellRouteHour(itemHrid ?? route.result?.requirementCosts?.[0]?.itemHrid, route)
                    : null;
            // Where the market cannot supply the catalyst, everything on the line is the setup that earns more without it
            const shown = bounded?.route ?? route;
            const gainPerHour = bounded ? bounded.perHour : fullGain;
            const atLeast = shown.partlyUnpriced ? '≥' : '';
            const figure = `${atLeast}${formatKMB(shown.valuePerUnit)}/unit`;
            const perUnit =
                shown.secondsPerUnit > 0 && shown.secondsPerUnit < 9.95
                    ? `${shown.secondsPerUnit.toFixed(1)}s`
                    : timeReadable(shown.secondsPerUnit);
            const parts = [`${atLeast}${formatKMB(shown.margin)}/unit more than selling`];
            if (shown.timeCostPerUnit > 0) parts.push(`after ${formatKMB(shown.timeCostPerUnit)} time`);
            parts.push(`${perUnit}/unit`);
            const pace = bounded?.pace ?? 1;
            const held = bounded?.supply ? ` (${bounded.supply.label})` : '';
            const overRate = shown.timeCostPerUnit > 0 ? ' over your gold rate' : '';
            const hourly = gainPerHour > 0 ? `${atLeast}+${formatKMB(gainPerHour)}/hr${overRate}` : '';
            // Before the time value comes off, to read against the other hourly figures and the gold rate itself
            const totalPerHour =
                overRate && gainPerHour !== null
                    ? `${atLeast}${formatKMB(gainPerHour + ((shown.timeCostPerUnit * 3600) / shown.secondsPerUnit) * pace)}/hr`
                    : '';
            if (hourly && totalPerHour) parts.push(`${totalPerHour} more than selling before time value`);
            if (hourly) parts.push(`${atLeast}${formatKMB(gainPerHour)}/hr of alchemy more than selling${overRate}`);
            const caveat = shown.partlyUnpriced
                ? '<span style="opacity: 0.7; font-size: 0.9em;"> (an output unpriced)</span>'
                : '';
            const missing = unpricedNote(shown.unpriced, nameOf, isCrate);
            if (missing) parts.push(missing);
            if (bounded?.supply) parts.push(bounded.supply.detail);
            if (bounded?.instead) {
                parts.push(catalystNote(shown.result?.winningCatalystHrid || null, bounded.instead));
            }
            if (bounded?.buysCopies) parts.push(BOUGHT_COPIES_NOTE);
            const hover = escapeAttribute(`${sellingTitle()}\n${parts.join(' · ')}`);
            const label = shown.actionType.charAt(0).toUpperCase() + shown.actionType.slice(1);
            const usual = sameCharacter() ? sellRouteUsualNote(shown) : '';
            if (shown.backed === false) {
                // Gray and after the rest: the outputs sell far above what anyone offers for them
                const why =
                    `The figure is at the asking price: ${offersText(shown.buyersPay, 2)}. ` +
                    `Buy offers for the outputs reach under ${MIN_BUYER_PERCENT}% of their value at your sell price. ` +
                    "Buyers pay: what one unit's outputs bring at the best buy offers, before tax.";
                html += `<div data-selling-action="${shown.actionType}" style="color: ${config.COLOR_TEXT_SECONDARY};" title="${hover} · ${escapeAttribute(why)}">`;
                html += `• ${label}: ${atLeast}+${formatKMB(shown.margin)}/unit listed, ${offersText(shown.buyersPay)}${usual}</div>`;
                continue;
            }
            html += `<div data-selling-action="${shown.actionType}" style="color: ${config.COLOR_TOOLTIP_PROFIT};" title="${hover}">`;
            const versus = `vs ${formatKMB(sellValue)} after tax`;
            const bold = (text) =>
                `<span style="color: ${config.COLOR_TOOLTIP_PROFIT}; font-weight: bold;">${text}</span>`;
            // The hourly gain leads; without one the per-unit value leads
            html += hourly
                ? `• ${label}: ${bold(totalPerHour ? `${totalPerHour}, ${hourly}` : hourly)}${held} (${figure} ${versus})${caveat}${usual}</div>`
                : `• ${label}: ${bold(figure)} ${versus}${held}${caveat}${usual}</div>`;
        }
        if (!routes.length && bestLoser) {
            const atLeast = bestLoser.partlyUnpriced ? '≥' : '';
            const caveat = bestLoser.partlyUnpriced ? ' (an output unpriced)' : '';
            const missing = unpricedNote(bestLoser.unpriced, nameOf, isCrate);
            // The working, as a winning line shows it: the time charged at the gold rate is often the gap
            const parts = [];
            if (bestLoser.timeCostPerUnit > 0) {
                parts.push(
                    `${atLeast}${formatKMB(bestLoser.valuePerUnit + bestLoser.timeCostPerUnit)}/unit before ` +
                        `${formatKMB(bestLoser.timeCostPerUnit)} time at your gold rate`
                );
            }
            if (bestLoser.secondsPerUnit > 0) {
                parts.push(
                    bestLoser.secondsPerUnit < 9.95
                        ? `${bestLoser.secondsPerUnit.toFixed(1)}s/unit`
                        : `${timeReadable(bestLoser.secondsPerUnit)}/unit`
                );
            }
            if (missing) parts.push(missing);
            const hover = escapeAttribute(parts.length ? `${sellingTitle()}\n${parts.join(' · ')}` : sellingTitle());
            // Red: selling beats every alchemy action, so the line reads at a glance like the winning ones
            html += `<div class="mwi-selling-loser" style="color: ${config.COLOR_TOOLTIP_LOSS};" title="${hover}">`;
            html += `• Selling wins: ${formatKMB(sellValue)} after tax vs best alchemy `;
            html += `${atLeast}${formatKMB(bestLoser.valuePerUnit)}/unit (${bestLoser.actionType})${caveat}</div>`;
        }
        html += '</div></div>';
        return html;
    }

    /**
     * The craft routes that beat selling the units you hold, drawn under "Instead of selling" once worked out.
     * Nothing is drawn while they are being costed, for an item you do not hold, or when no craft wins.
     * @param {Element} tooltipElement
     * @param {string} itemHrid
     * @param {string} itemName - The name this tooltip was processed for
     * @returns {Promise<void>}
     */
    async injectCraftInsteadOfSellingDisplay(tooltipElement, itemHrid, itemName) {
        try {
            const first = liveCraftRoutes(itemHrid);
            const routes = first.pending ? await settleCraftRoutes(itemHrid) : first.routes;
            // The pointer may have moved to another item while the recipes were costed
            if (tooltipElement.dataset.pricesProcessedItem !== itemName || !tooltipElement.isConnected) return;
            if (!routes.length) return;
            // Either switch may have been turned off while the recipes were costed
            if (!config.getSetting(SELLING_SETTING) || !config.getSetting(CRAFT_SELLING_SETTING)) return;
            const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
            if (!tooltipText || tooltipText.querySelector('.mwi-craft-instead-lines')) return;
            const lines = this.buildCraftInsteadOfSellingHTML(itemHrid, routes);
            const selling = tooltipText.querySelector(`.${SELLING_SECTION_CLASS}`);
            const container = selling?.firstElementChild;
            if (container) {
                // Before a red "Selling wins" line, so the greens read first and the red stays about alchemy
                const loser = container.querySelector('.mwi-selling-loser');
                if (loser) loser.insertAdjacentHTML('beforebegin', lines);
                // Into the list under the heading, not beside it, where they would miss its smaller, indented text
                else (container.lastElementChild || container).insertAdjacentHTML('beforeend', lines);
            } else {
                const divided = !tooltipText.querySelector(`.${INSTEAD_SECTION_CLASS}`);
                const div = dom.createStyledDiv(
                    { color: config.COLOR_TOOLTIP_INFO, marginTop: divided ? '8px' : '2px' },
                    '',
                    CRAFT_SECTION_CLASS
                );
                div.innerHTML =
                    (divided
                        ? '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">'
                        : '<div>') +
                    sectionHeading('Instead of selling:') +
                    lines +
                    '</div>';
                tooltipText.appendChild(div);
            }
            dom.fixTooltipOverflow(tooltipElement, { forceTop: config.getSetting('itemTooltip_pinTop') });
        } catch (error) {
            console.error('[TooltipPrices] Craft-instead-of-selling lines failed:', error);
        }
    }

    /**
     * One line per craft route: what to craft, the level, and what one held unit becomes against its sale.
     * @param {string} heldHrid - The held item
     * @param {Array<Object>} routes - From `liveCraftRoutes`, best margin first
     * @returns {string}
     */
    buildCraftInsteadOfSellingHTML(heldHrid, routes) {
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
        const held = dataManager
            .getInventory?.()
            ?.find((stack) => stack?.itemHrid === heldHrid && !stack.enhancementLevel);
        let html = '<div class="mwi-craft-instead-lines">';
        for (const route of routes) {
            const product = `${nameOf(route.productHrid)}${route.level > 0 ? ` +${route.level}` : ''}`;
            const parts = [
                `Sells for ${formatKMB(route.productSale)} after tax${route.level > 0 ? ` at +${route.level}` : ''}`,
                `uses ${unitsText(route.heldUnitsPerProduct)} ${nameOf(heldHrid)} per item at ${formatKMB(route.sellValue)} each (what selling it brings)`,
            ];
            if (route.boughtHeldPerProduct > 0) {
                parts.push(`you hold ${formatKMB(Number(held?.count) || 0)}, the rest bought at your buy price`);
            }
            parts.push(`other inputs ${formatKMB(route.otherInputsPerProduct)}`);
            if (route.enhanceCostPerProduct > 0) parts.push(`enhancing ${formatKMB(route.enhanceCostPerProduct)}`);
            if (route.timeCostPerProduct > 0) {
                parts.push(
                    `${formatKMB(route.timeCostPerProduct)} for ${timeReadable(route.secondsPerProduct)} at your gold rate`
                );
            }
            const hover = escapeAttribute(`${craftSellingTitle()}\n${parts.join(' · ')}`);
            if (route.backed === false) {
                // Gray and after the rest: the figure is at an asking price that buy offers come nowhere near
                const why = `+${formatKMB(route.margin)}/unit at the asking price, ${offersText(route.buyersPay, 2)}${route.buyersPay > 0 ? ' per item' : ''}`;
                html += `<div style="color: ${config.COLOR_TEXT_SECONDARY};" title="${hover} · ${escapeAttribute(why)}">`;
                // The product's name takes the room, so the unit and the asking price are in the hover
                html += `• Craft ${product}: +${formatKMB(route.margin)}, ${offersText(route.buyersPay)}</div>`;
                continue;
            }
            const bold = (text) =>
                `<span style="color: ${config.COLOR_TOOLTIP_PROFIT}; font-weight: bold;">${text}</span>`;
            html += `<div style="color: ${config.COLOR_TOOLTIP_PROFIT};" title="${hover}">`;
            html += `• Craft ${product}: ${bold(`+${formatKMB(route.margin)}/unit`)} `;
            html += `(${formatKMB(route.valuePerUnit)}/unit vs ${formatKMB(route.sellValue)} after tax)</div>`;
        }
        return `${html}</div>`;
    }

    /**
     * Put the "Keep for self-use" chip on an item tooltip.
     * @param {Element} tooltipElement
     * @param {string} itemHrid
     * @param {string} itemName - The name this tooltip was processed for
     * @returns {Promise<void>}
     */
    async injectKeepChip(tooltipElement, itemHrid, itemName) {
        try {
            const kept = (await selfUseWanted.getSet()).has(itemHrid);
            // The pointer may have moved to another item during the read, or the chip been
            // switched off while it was pending
            if (tooltipElement.dataset.pricesProcessedItem !== itemName) return;
            if (!config.getSetting(KEEP_CHIP_SETTING)) return;
            const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
            if (!tooltipText || tooltipText.querySelector(`.${KEEP_SECTION_CLASS}`)) return;
            const div = dom.createStyledDiv(
                { color: config.COLOR_TOOLTIP_INFO, marginTop: '4px', fontSize: '0.85em', opacity: '0.7' },
                '',
                KEEP_SECTION_CLASS
            );
            div.innerHTML = buildKeepChipHTML(itemHrid, kept);
            tooltipText.appendChild(div);
        } catch (error) {
            console.error('[TooltipPrices] Keep chip failed:', error);
        }
    }

    /**
     * Extract enhancement level from tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @returns {number} Enhancement level (0 if not enhanced)
     */
    extractEnhancementLevel(tooltipElement) {
        return tooltipObserver.classify(tooltipElement).enhancementLevel;
    }

    /**
     * Inject enhancement display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} enhancementData - Enhancement analysis data
     */
    injectEnhancementDisplay(tooltipElement, enhancementData) {
        const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        if (tooltipText.querySelector('.market-enhancement-injected')) {
            return;
        }

        // Create enhancement display container
        const enhancementDiv = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO },
            '',
            'market-enhancement-injected'
        );

        // Build HTML using the tooltip-enhancement module
        enhancementDiv.innerHTML = buildEnhancementTooltipHTML(enhancementData);

        tooltipText.appendChild(enhancementDiv);
    }

    /**
     * Extract item HRID from tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @returns {string|null} Item HRID or null
     */
    extractItemHrid(tooltipElement) {
        // Try to find the item HRID from the tooltip's data attributes or content
        // The game uses React, so we need to find the HRID from the displayed name

        const nameElement = tooltipElement.querySelector('div[class*="ItemTooltipText_name"]');
        if (!nameElement) {
            return null;
        }

        let itemName = nameElement.textContent.trim();

        // Strip enhancement level only (e.g., "+10" from "Griffin Bulwark ★ +10")
        // Leave ★ intact so extractItemHridFromName can try the (R) variant first
        itemName = itemName.replace(REGEX_ENHANCEMENT_STRIP, '').trim();

        return this.extractItemHridFromName(itemName);
    }

    /**
     * Extract item HRID from item name
     * @param {string} itemName - Item name
     * @returns {string|null} Item HRID or null
     */
    extractItemHridFromName(itemName) {
        // Strip enhancement level (e.g., "+10" from "Griffin Bulwark ★ +10")
        itemName = itemName.replace(REGEX_ENHANCEMENT_STRIP, '').trim();

        const initData = dataManager.getInitClientData();
        if (!initData || !initData.itemDetailMap) {
            return null;
        }

        // Build or return cached itemName -> HRID map
        let map;
        if (this.itemNameToHridCache && this.itemNameToHridCacheSource === initData.itemDetailMap) {
            map = this.itemNameToHridCache;
        } else {
            map = new Map();
            for (const [hrid, item] of Object.entries(initData.itemDetailMap)) {
                map.set(item.name, hrid);
            }

            // Only cache if we got actual entries (avoid poisoning with empty map)
            if (map.size > 0) {
                this.itemNameToHridCache = map;
                this.itemNameToHridCacheSource = initData.itemDetailMap;
            }
        }

        // 1. Exact match (handles base items and items already in "(R)" form)
        if (map.has(itemName)) return map.get(itemName);

        // 2. ★ → (R) substitution for refined items ("Dodocamel Gauntlets ★" → "Dodocamel Gauntlets (R)")
        if (itemName.includes('★')) {
            const refinedVariant = itemName.replace(/\s*★/g, ' (R)').replace(/\s+/g, ' ').trim();
            if (map.has(refinedVariant)) return map.get(refinedVariant);

            // 3. Strip ★ entirely as a last-resort fallback
            const baseName = itemName.replace(REGEX_REFINED_STAR, '').trim();
            return map.get(baseName) || null;
        }

        return null;
    }

    /**
     * Extract item amount from tooltip (for stacks)
     * @param {Element} tooltipElement - Tooltip element
     * @returns {number} Item amount (default 1)
     */
    extractItemAmount(tooltipElement) {
        const text = tooltipElement.textContent;
        return parseItemCount(text, 1);
    }

    /**
     * Get artisan-adjusted amount if tooltip is inside an action panel.
     * @param {Element} tooltipElement - Tooltip popper element
     * @param {number} baseAmount - Base recipe amount from tooltip
     * @returns {number|null} Adjusted amount, or null if not applicable
     */
    _getArtisanAdjustedAmount(tooltipElement, baseAmount) {
        if (baseAmount <= 1) return null;
        if (!config.getSetting('itemTooltip_artisanPrices')) return null;

        const trigger = document.querySelector(`[aria-describedby="${tooltipElement.id}"]`);
        if (!trigger) return null;

        const actionPanel =
            trigger.closest('[class*="SkillActionDetail_regularComponent"]') ||
            trigger.closest('[class*="SkillActionDetail_enhancingComponent"]');
        if (!actionPanel) return null;

        const actionNameEl = actionPanel.querySelector('[class*="SkillActionDetail_name"]');
        if (!actionNameEl) return null;

        // Name first: an exact English match costs nothing, and the fiber lookup walks the whole React
        // tree, which this path runs on every ingredient hovered. The fiber resolves a translated name.
        const actionHrid =
            getActionHridFromName(actionNameEl.textContent.trim()) || getActionHridFromFiber(actionPanel);
        if (!actionHrid) return null;

        const actionDetails = dataManager.getActionDetails(actionHrid);
        if (!actionDetails) return null;

        const artisanBonus = calculateArtisanBonus(actionDetails);
        if (artisanBonus <= 0) return null;

        const adjusted = Math.ceil(baseAmount * (1 - artisanBonus));
        if (adjusted >= baseAmount) return null;

        return adjusted;
    }

    /**
     * Inject price display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} price - { ask, bid }
     * @param {number} amount - Item amount (base recipe amount)
     * @param {boolean} isCollectionTooltip - True if this is a collection tooltip
     * @param {number|null} artisanAmount - Artisan-adjusted amount, or null if not applicable
     * @param {string|null} itemHrid - Item HRID for tax rate lookup
     */
    injectPriceDisplay(
        tooltipElement,
        price,
        amount,
        isCollectionTooltip = false,
        artisanAmount = null,
        itemHrid = null
    ) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            console.warn('[TooltipPrices] Could not find tooltip text container');
            return;
        }

        if (tooltipText.querySelector('.market-price-injected')) {
            return;
        }

        // Create price display
        const priceDiv = dom.createStyledDiv({ color: config.COLOR_TOOLTIP_INFO }, '', 'market-price-injected');

        // Show message if no market data at all
        if (price.ask <= 0 && price.bid <= 0) {
            priceDiv.innerHTML = `Price: <span style="color: ${config.COLOR_TEXT_SECONDARY}; font-style: italic;">No market data</span>`;
            tooltipText.appendChild(priceDiv);
            return;
        }

        // A side filled in from the game's value map is an estimate, not a listing: a leading ~ says so
        const askMark = price.askEstimated ? '~' : '';
        const bidMark = price.bidEstimated ? '~' : '';
        if (price.askEstimated || price.bidEstimated) {
            priceDiv.title = '~ marks a price estimated from the game value map, not read off a live listing';
        }

        // Format prices, using "-" for missing values
        const askDisplay = price.ask > 0 ? askMark + formatTooltipPrice(price.ask) : '-';
        const bidDisplay = price.bid > 0 ? bidMark + formatTooltipPrice(price.bid) : '-';

        // Calculate totals when at least ask exists and amount > 1
        const effectiveAmount = artisanAmount || amount;
        let totalDisplay = '';
        if (effectiveAmount > 1 && price.ask > 0) {
            const amountLabel = ` ×${numberFormatter(effectiveAmount)}`;
            const totalAsk = askMark + formatTooltipPrice(price.ask * effectiveAmount);
            if (price.bid > 0) {
                const totalBid = bidMark + formatTooltipPrice(price.bid * effectiveAmount);
                totalDisplay = ` (${totalAsk} / ${totalBid}${amountLabel})`;
            } else {
                totalDisplay = ` (${totalAsk}${amountLabel})`;
            }
        }

        // Format: "Price: 1,200 / 950" or "Price: 1,200 / -" or "Price: - / 950"
        priceDiv.innerHTML = `Price: ${askDisplay} / ${bidDisplay}${totalDisplay}`;

        if (config.getSetting('itemTooltip_effectivePrices') && (price.ask > 0 || price.bid > 0)) {
            const taxRate = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
            const effAsk =
                price.ask > 0 ? askMark + formatTooltipPrice(calculatePriceAfterTax(price.ask, taxRate)) : '-';
            const effBid =
                price.bid > 0 ? bidMark + formatTooltipPrice(calculatePriceAfterTax(price.bid, taxRate)) : '-';
            priceDiv.innerHTML += `<br><span style="color: ${config.COLOR_TEXT_SECONDARY};">Eff: ${effAsk} / ${effBid}</span>`;
        }

        tooltipText.appendChild(priceDiv);
    }

    /**
     * Inject profit display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} profitData - Profit calculation data
     * @param {boolean} isCollectionTooltip - True if this is a collection tooltip
     * @param {string[]} [simulated] - Short names of the scrolls the figures assume (the tiles' simulation)
     * @param {Object|null} [heldBasis] - The figure the held-materials line reads (see {@link heldCraftCompare})
     */
    /**
     * Measure the volumes a drawn block reads and draw it again, unless the tooltip has moved on. Nothing is waited
     * for, and nothing is asked with the cap off, or for what is measured already or cannot be traded.
     * @param {Element} tooltipElement
     * @param {Element} node - The block
     * @param {Array<{itemHrid: string, enhancementLevel?: number}>} items
     * @param {() => void} redraw
     * @returns {Promise<void>}
     */
    async warmVolumes(tooltipElement, node, items, redraw) {
        try {
            if (!liquidityCapEnabled()) return;
            const wanted = items.filter(
                (item) =>
                    item.itemHrid &&
                    item.itemHrid !== '/items/coin' &&
                    dataManager.getItemDetails(item.itemHrid)?.isTradable === true &&
                    volumeUnknown(item.itemHrid, item.enhancementLevel || 0)
            );
            if (!wanted.length) return;
            const hovered = tooltipElement.dataset.pricesProcessedItem;
            const moved = () => !node.isConnected || tooltipElement.dataset.pricesProcessedItem !== hovered;
            // A pointer sweeping the inventory asks for nothing: only an item it rests on is looked up
            await new Promise((resolve) => setTimeout(resolve, VOLUME_DWELL_MS));
            if (moved()) return;
            await prefetchLiquidity(wanted);
            if (moved()) return;
            redraw();
            dom.fixTooltipOverflow(tooltipElement, { forceTop: config.getSetting('itemTooltip_pinTop') });
        } catch (error) {
            console.error('[TooltipPrices] Measuring market volume failed:', error);
        }
    }

    /**
     * The craft profit's hourly and daily figures as shown: held to what its outputs sell, as the action bar holds
     * them. A copy; the result every other reader takes stays as it was.
     * @param {Object} profitData
     * @returns {{profitPerHour: number, profitPerDay: number, mark: string}}
     */
    _boundCraftHour(profitData) {
        const { profitPerHour, profitPerDay } = profitData;
        const raw = { profitPerHour, profitPerDay, mark: '' };
        // Personal use sells nothing, so no sale volume holds it
        if (profitData.excludeSellTax) return raw;
        const bounded = capProfitRateCached({ goldPerHour: profitPerHour, sells: sellsFromProfitData(profitData) });
        const unknown = (bounded.unmeasured ?? []).some((entry) =>
            volumeUnknown(entry.itemHrid, entry.enhancementLevel || 0)
        );
        const note = unknown ? ` <span style="opacity: 0.7; font-size: 0.9em;">(${VOLUME_NOT_KNOWN})</span>` : '';
        if (!bounded.capped) return { ...raw, mark: note };
        return {
            profitPerHour: bounded.goldPerHour,
            profitPerDay: profitPerDay * bounded.limit.throttle,
            mark: liquidityMarkerHtml(bounded.limit, { compact: true }) + note,
        };
    }

    injectProfitDisplay(
        tooltipElement,
        profitData,
        isCollectionTooltip = false,
        simulated = [],
        heldBasis = null,
        warm = true,
        sameCharacter = characterGuard()
    ) {
        const scrollMark = tileScrollMarker(simulated);
        const scrollTitle = tileScrollTitle(simulated);
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        if (tooltipText.querySelector('.market-profit-injected')) {
            return;
        }

        // Create profit display container
        const profitDiv = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
            '',
            'market-profit-injected'
        );

        // Check if detailed view is enabled
        const showDetailed = config.getSetting('itemTooltip_detailedProfit');

        // Build profit display
        let html = '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">';

        if (profitData.itemPrice.bid > 0 && profitData.itemPrice.ask > 0) {
            // Market data available - show profit
            html += '<div style="font-weight: bold; margin-bottom: 4px;">PROFIT</div>';
            html += '<div style="font-size: 0.9em; margin-left: 8px;">';

            const shown = this._boundCraftHour(profitData);
            const { attr: marksAttr, mark: marks, bound } = this._profitMarks(profitData, simulated);
            // A figure with an unpriced part is a bound, not an answer: it does not take the profit or loss color
            const profitColor = bound
                ? config.COLOR_TOOLTIP_INFO
                : profitData.profitPerHour >= 0
                  ? config.COLOR_TOOLTIP_PROFIT
                  : config.COLOR_TOOLTIP_LOSS;
            html += `<div style="color: ${profitColor}; font-weight: bold;"${marksAttr}>Net: ${bound}${formatKMB(shown.profitPerHour)}/hr (${bound}${formatKMB(shown.profitPerDay)}/day)${marks}${shown.mark}</div>`;
            if (sameCharacter()) html += craftUsualNote(profitData, (data) => this._boundCraftHour(data));

            // Show detailed breakdown if enabled
            if (showDetailed) {
                html += this.buildDetailedProfitDisplay(profitData, true, simulated);
            } else {
                html += artisanSwingLine(profitData, ' font-size: 0.85em;');
            }
        } else {
            // No market data - show cost summary (compact) or materials table (detailed)
            html += '<div style="font-size: 0.9em; margin-left: 8px;">';

            if (showDetailed) {
                html += this.buildDetailedProfitDisplay(profitData, false, simulated);
            } else {
                // A material nobody prices adds nothing to the sum, so the cost is a floor
                const costFloor = (profitData.materialCosts || []).some((material) => material?.missingPrice);
                const costTitle = costFloor ? ' title="A material has no price, so this cost is a floor."' : '';
                html += `<div style="font-weight: bold; color: ${config.COLOR_TOOLTIP_INFO};"${costTitle}>Cost: ${costFloor ? '≥ ' : ''}${formatKMB(profitData.costPerItem)}/item</div>`;
            }
        }

        if (config.getSetting('itemTooltip_ownUseCompare') && !cannotBuy()) {
            // The producing action, for the multi-output gate; a lookup that
            // cannot run (no game data yet) skips the gate rather than the line
            const ownUseAction = dataManager.getActionDetails?.(profitData.actionHrid) ?? null;
            const line = ownUseLine(ownUseCompare(profitData, ownUseAction));
            if (line) {
                const title =
                    (scrollTitle ? `${scrollTitle} ` : '') +
                    'Buying vs crafting at your own bench cost per item (materials + teas, your efficiency and ' +
                    'Gourmet). Both sides use your profit pricing mode, so the buy figure is the ask or the bid ' +
                    'that mode would pay. No sales tax on either side — a consumed item is never sold.';
                html += `<div style="color: ${line.color}; margin-top: 4px;" title="${escapeAttribute(title)}">${line.text}${scrollMark}</div>`;
            }
        }

        // An Iron Cow character cannot sell the materials on the market, so there is no choice to show
        if (config.getSetting(HELD_CRAFT_SETTING) && !isIronCowCharacter()) {
            const basis = heldBasis ?? profitData;
            const action = dataManager.getActionDetails?.(basis?.actionHrid) ?? null;
            const line = heldCraftLine(
                heldCraftCompare(basis, action, {
                    sellOf: (hrid) => getItemPriceInfo(hrid, { context: 'profit', side: 'sell' }),
                })
            );
            if (line) {
                const title =
                    (scrollTitle ? `${scrollTitle} ` : '') +
                    'For materials you already hold (dungeon drops, say): crafting them and selling the result, ' +
                    'against selling the materials as they are. Each material is worth what selling it brings ' +
                    'under your pricing mode, after the sales tax; teas are still bought; the output is priced ' +
                    'as in the profit line.';
                html += `<div style="color: ${line.color}; margin-top: 4px;" title="${escapeAttribute(title)}">${line.text}${scrollMark}</div>`;
            }
        }

        html += '</div>';
        html += '</div>';

        profitDiv.innerHTML = html;
        tooltipText.appendChild(profitDiv);

        if (!warm || profitData.excludeSellTax || !(profitData.profitPerHour > 0)) return;
        this.warmVolumes(tooltipElement, profitDiv, sellsFromProfitData(profitData), () => {
            const next = profitDiv.nextSibling;
            profitDiv.remove();
            // Drawn once more in its old place, and not warmed again
            this.injectProfitDisplay(
                tooltipElement,
                profitData,
                isCollectionTooltip,
                simulated,
                heldBasis,
                false,
                sameCharacter
            );
            const drawn = tooltipText.querySelector('.market-profit-injected');
            if (drawn && next) tooltipText.insertBefore(drawn, next);
        });
    }

    /**
     * What one craft of an item uses besides its own upgrade item, on both sides of the book. The upgrade item has a
     * row of its own, so each side's Total is what this one route costs at that side's prices: a side on which
     * another route is cheaper never lends its figure to a row about this one.
     * @param {string} itemHrid
     * @returns {{askPrice: number, bidPrice: number, askPartial: boolean, bidPartial: boolean, askUnpriced: boolean,
     *   bidUnpriced: boolean}} Per copy; unpriced when nothing it uses has a price on that side
     */
    _craftedLevelPrices(itemHrid) {
        const ask = getProductionCostDetailed(itemHrid, 'ask').direct;
        const bid = getProductionCostDetailed(itemHrid, 'bid').direct;
        const unpriced = (direct) => !direct || (direct.partial && !(direct.cost > 0));
        return {
            askPrice: ask?.cost ?? 0,
            bidPrice: bid?.cost ?? 0,
            askPartial: Boolean(ask?.partial),
            bidPartial: Boolean(bid?.partial),
            askUnpriced: unpriced(ask),
            bidUnpriced: unpriced(bid),
        };
    }

    /**
     * Get upgrade chain sub-rows for a crafted upgrade item (recursive).
     * Each row represents one level of the chain with its direct inputs cost only.
     * @param {string} itemHrid - Upgrade item to expand
     * @param {number} depth - Current nesting depth
     * @param {number} craftedLevels - Levels of the chain the calculator crafts, the upgrade item itself included
     * @returns {Array} Flat array of sub-row objects, per copy
     */
    _getUpgradeChainRows(itemHrid, depth, craftedLevels) {
        const action = findProducingAction(itemHrid, { primaryOnly: true })?.action;
        if (!action || !action.upgradeItemHrid) return [];

        const upgradeHrid = action.upgradeItemHrid;
        const upgradeDetails = dataManager.getItemDetails(upgradeHrid);
        if (!upgradeDetails) return [];

        if (depth < craftedLevels) {
            const row = { itemName: `Craft ${upgradeDetails.name}`, amount: 1, depth };
            Object.assign(row, this._craftedLevelPrices(upgradeHrid));
            return [row, ...this._getUpgradeChainRows(upgradeHrid, depth + 1, craftedLevels)];
        }

        // Bought: a side nothing sells it on falls back to its craft cost. A partial one (an input nothing prices
        // was counted as 0) is no quote: the row is a "-" and the Total a floor, not a cheap figure
        const quotedPrice = (resolved) => (resolved.partial ? 0 : (resolved.price ?? 0));
        const ask = resolveItemPrice(upgradeHrid, { mode: 'ask', side: 'buy' });
        const bid = resolveItemPrice(upgradeHrid, { mode: 'bid', side: 'buy' });
        const row = {
            itemName: cannotBuy() ? upgradeDetails.name : `Buy ${upgradeDetails.name}`,
            amount: 1,
            askPrice: quotedPrice(ask),
            bidPrice: quotedPrice(bid),
            depth,
            askEstimated: Boolean(ask.estimated),
            bidEstimated: Boolean(bid.estimated),
        };
        row.askUnpriced = !(row.askPrice > 0);
        row.bidUnpriced = !(row.bidPrice > 0);
        return [row];
    }

    /**
     * The rows of an upgrade item the profit calculator crafts, adding up to the figure it charged for the item on the
     * side it prices on: a Gourmet copy saves its share of a craft, so a level needs less than one of the next.
     * @param {Object} material - The calculator's upgrade line (`askPrice` is its figure per copy, whatever the side)
     * @param {Array<{crafts: number}>} actions - The calculator's `upgradeChainActions`
     * @param {'ask'|'bid'} side - The side the calculator buys on
     * @returns {Object} The item's row, with `subRows` for the levels below it
     */
    _craftedUpgradeRow(material, actions, side) {
        // Split: show only direct inputs cost on this row, sub-rows handle deeper chain
        const subRows = this._getUpgradeChainRows(material.itemHrid, 1, actions.length);
        const row = {
            ...material,
            itemName: `Craft ${material.itemName}`,
            ...this._craftedLevelPrices(material.itemHrid),
            subRows,
        };

        const rows = [row, ...subRows];
        const crafted = rows.slice(0, actions.length);
        const scaleCrafted = (share) => {
            for (const [level, entry] of crafted.entries()) {
                entry.askPrice *= share(level);
                entry.bidPrice *= share(level);
            }
        };
        const copies = (level) => (level === 0 ? 1 : actions[level - 1].crafts);
        for (const [index, sub] of subRows.entries()) sub.amount = copies(index + 1);
        scaleCrafted((level) => actions[level].crafts / copies(level));

        // What is left is Artisan under Invigoration, which the calculator weighs by the crafts each outcome makes
        const key = side === 'bid' ? 'bidPrice' : 'askPrice';
        const sum = (list) => list.reduce((total, entry) => total + entry[key] * entry.amount, 0);
        const share = (material.askPrice - sum(rows.slice(actions.length))) / sum(crafted);
        if (share > 0 && Number.isFinite(share)) scaleCrafted(() => share);
        return row;
    }

    /**
     * The "Best plan" rows of the materials table: the whole-tree cost of one craft action, each
     * ingredient bought or crafted whichever is cheaper all the way down (the crafting plan's walk).
     * Shown only when it differs from the Total row, with a note, so the two are never silently
     * different. A sub-material nobody can price is never counted as 0: the figure becomes a lower
     * bound, marked with a leading ≥, and says so in the note.
     * @param {Object} profitData - Profit calculation data
     * @param {number} totalAsk - The table's one-level Total, ask side
     * @param {number} totalBid - The table's one-level Total, bid side
     * @returns {string} Table rows, or '' when there is nothing to add
     */
    _buildBestPlanRows(profitData, totalAsk, totalBid) {
        if (!profitData.itemHrid || !config.getSetting('itemTooltip_craftCostSubMaterials')) return '';
        // The flat setting asks for the direct recipe only
        if (config.getSetting('itemTooltip_detailedProfitFlat')) return '';

        const ask = craftPlanPerAction(profitData, 'ask');
        const bid = craftPlanPerAction(profitData, 'bid');
        if (!ask || !bid) return '';

        const differs = (plan, total) => plan.cost > 0 && Math.abs(plan.cost - total) > 0.5;
        if (!differs(ask, totalAsk) && !differs(bid, totalBid)) return '';

        const cell = (plan) => (plan.cost > 0 ? `${plan.partial ? '≥ ' : ''}${formatKMB(plan.cost)}` : '-');
        const partial = ask.partial || bid.partial;
        const note = [
            'Best plan crafts sub-materials when cheaper.',
            ask.gourmet || bid.gourmet ? 'Their cost counts Gourmet on average.' : '',
            partial ? 'A sub-material has no market price, so ≥ marks a floor.' : '',
            'Profit above uses the Total row.',
        ]
            .filter(Boolean)
            .join(' ');

        let html = `<tr style="border-bottom: 1px solid ${config.COLOR_BORDER};">`;
        html += '<td style="padding: 2px 4px; font-weight: bold;">Best plan</td>';
        html += '<td style="padding: 2px 4px; text-align: center;"></td>';
        html += `<td style="padding: 2px 4px; text-align: right;">${cell(ask)}</td>`;
        html += `<td style="padding: 2px 4px; text-align: right;">${cell(bid)}</td>`;
        html += '</tr>';
        html += `<tr><td colspan="4" style="padding: 2px 4px; opacity: 0.7; font-style: italic;">${note}</td></tr>`;
        return html;
    }

    /**
     * The title and marker a craft-profit figure carries: the tiles' simulated scrolls it assumes and the
     * personal-use sell-tax exclusion it was computed under (both are things the tile marks too).
     * @param {Object} profitData - Craft profit (`excludeSellTax`)
     * @param {string[]} simulated - Short names of the scrolls the figures assume
     * @returns {{attr: string, mark: string, bound: string}} A ` title="..."` attribute (or empty), a marker
     *   string, and the prefix every figure takes when a part of it has no price (see {@link craftProfitBound})
     */
    _profitMarks(profitData, simulated) {
        const excluded = Boolean(profitData?.excludeSellTax);
        const bound = craftProfitBound(profitData);
        const title = [bound?.note ?? '', tileScrollTitle(simulated), excluded ? SELL_TAX_EXCLUDED_TOOLTIP : '']
            .filter(Boolean)
            .join(' ');
        return {
            attr: title ? ` title="${escapeAttribute(title)}"` : '',
            mark: `${tileScrollMarker(simulated)}${sellTaxMarker(excluded)}`,
            bound: bound?.mark ?? '',
        };
    }

    /**
     * Build detailed profit display with materials table
     * @param {Object} profitData - Profit calculation data
     * @returns {string} HTML string for detailed display
     */
    buildDetailedProfitDisplay(profitData, showProfitSummary = true, simulated = []) {
        let html = '';

        // Materials table
        if (profitData.materialCosts && profitData.materialCosts.length > 0) {
            html += '<div style="margin-top: 8px;">';
            html += `<table style="width: 100%; border-collapse: collapse; font-size: 0.85em; color: ${config.COLOR_TOOLTIP_INFO};">`;

            // Table header
            html += `<tr style="border-bottom: 1px solid ${config.COLOR_BORDER};">`;
            html += '<th style="padding: 2px 4px; text-align: left;">Material</th>';
            html += '<th style="padding: 2px 4px; text-align: center;">Count</th>';
            html += '<th style="padding: 2px 4px; text-align: right;">Ask</th>';
            html += '<th style="padding: 2px 4px; text-align: right;">Bid</th>';
            html += '</tr>';

            // Resolve prices for all materials through unified chain
            const materialsWithPrices = profitData.materialCosts.map((material) => {
                if (material.itemHrid === '/items/coin') {
                    return { ...material, askPrice: 1, bidPrice: 1 };
                }
                // Crafted or bought is the calculator's choice, so the rows and the profit under them agree
                if (material.isCrafted) {
                    return this._craftedUpgradeRow(
                        material,
                        profitData.upgradeChainActions?.length ? profitData.upgradeChainActions : [{ crafts: 1 }],
                        ownUseBuyBasis(profitData.pricingMode)
                    );
                }

                // A material with no quote on a side adds nothing to that side's Total: the row says "-"
                // and the Total becomes a floor, instead of a 0 that reads like a free input
                const askResolved = resolveItemPrice(material.itemHrid, { mode: 'ask', side: 'buy' });
                const bidResolved = resolveItemPrice(material.itemHrid, { mode: 'bid', side: 'buy' });
                // A partial craft cost is not a quote: unpriced, like a side with no listing
                const askQuote = askResolved.partial ? null : askResolved.price;
                const bidQuote = bidResolved.partial ? null : bidResolved.price;
                const askPrice = askQuote ?? 0;
                let bidPrice = bidQuote ?? 0;

                if (material.isUpgradeItem) {
                    const craftEnabled = config.getSetting('profitCalc_craftUpgradeItems');
                    // Flat mode: price each ingredient at market and stop, instead
                    // of recursing into how a craftable ingredient is itself made.
                    const expandChain = craftEnabled && !config.getSetting('itemTooltip_detailedProfitFlat');
                    const unexpanded = { cost: 0, partial: false };
                    const craftedBid = expandChain ? getProductionCostDetailed(material.itemHrid, 'bid') : unexpanded;
                    const craftBid = craftedBid.cost;
                    let bidPartial = false;
                    let bidEstimated = Boolean(bidResolved.estimated);
                    // Only where nothing sells it: a cheaper craft is another route, not what buying it costs
                    if (craftBid > 0 && bidPrice === 0) {
                        bidPrice = craftBid;
                        bidPartial = craftedBid.partial;
                        bidEstimated = false;
                    }
                    // Nothing to buy it at and nothing to craft it from: unpriced, not free
                    return {
                        ...material,
                        itemName: cannotBuy() ? material.itemName : `Buy ${material.itemName}`,
                        askPrice,
                        bidPrice,
                        askUnpriced: !(askPrice > 0),
                        bidUnpriced: !(bidPrice > 0),
                        bidPartial,
                        askEstimated: Boolean(askResolved.estimated),
                        bidEstimated,
                    };
                }

                return {
                    ...material,
                    askPrice,
                    bidPrice,
                    askUnpriced: askQuote == null,
                    bidUnpriced: bidQuote == null,
                    askEstimated: Boolean(askResolved.estimated),
                    bidEstimated: Boolean(bidResolved.estimated),
                };
            });

            // Calculate totals (include sub-rows for correct additive sum)
            let totalCount = 0;
            let totalAsk = 0;
            let totalBid = 0;
            for (const m of materialsWithPrices) {
                totalCount += m.amount;
                totalAsk += m.askPrice * m.amount;
                totalBid += m.bidPrice * m.amount;
                if (m.subRows) {
                    for (const sub of m.subRows) {
                        totalCount += sub.amount;
                        totalAsk += sub.askPrice * sub.amount;
                        totalBid += sub.bidPrice * sub.amount;
                    }
                }
            }

            // Total row
            // A floor when a material has no quote; an estimate (~) when one is a value-map stand-in
            const allRows = materialsWithPrices.flatMap((m) => [m, ...(m.subRows ?? [])]);
            const boundMark = (unpricedKey, partialKey, estimatedKey) =>
                allRows.some((m) => m[unpricedKey] || m[partialKey])
                    ? '≥ '
                    : allRows.some((m) => m[estimatedKey])
                      ? '~'
                      : '';
            const askFloor = boundMark('askUnpriced', 'askPartial', 'askEstimated');
            const bidFloor = boundMark('bidUnpriced', 'bidPartial', 'bidEstimated');
            const priceCell = (price, unpriced, partial, estimated) => {
                if (unpriced) return '-';
                return `${partial ? '≥ ' : estimated ? '~' : ''}${formatKMB(price)}`;
            };
            html += `<tr style="border-bottom: 1px solid ${config.COLOR_BORDER};">`;
            html += '<td style="padding: 2px 4px; font-weight: bold;">Total</td>';
            html += `<td style="padding: 2px 4px; text-align: center;">${totalCount.toFixed(1)}</td>`;
            html += `<td style="padding: 2px 4px; text-align: right;">${askFloor}${formatKMB(totalAsk)}</td>`;
            html += `<td style="padding: 2px 4px; text-align: right;">${bidFloor}${formatKMB(totalBid)}</td>`;
            html += '</tr>';

            html += this._buildBestPlanRows(profitData, totalAsk, totalBid);

            // Material rows
            for (const material of materialsWithPrices) {
                html += '<tr>';
                html += `<td style="padding: 2px 4px;">${material.itemName}</td>`;
                html += `<td style="padding: 2px 4px; text-align: center;">${material.amount.toFixed(1)}</td>`;
                html += `<td style="padding: 2px 4px; text-align: right;">${priceCell(material.askPrice, material.askUnpriced, material.askPartial, material.askEstimated)}</td>`;
                html += `<td style="padding: 2px 4px; text-align: right;">${priceCell(material.bidPrice, material.bidUnpriced, material.bidPartial, material.bidEstimated)}</td>`;
                html += '</tr>';
                if (material.subRows) {
                    for (const sub of material.subRows) {
                        const indent = 8 + sub.depth * 10;
                        html += '<tr>';
                        html += `<td style="padding: 2px 4px; padding-left: ${indent}px; opacity: 0.8;">${sub.itemName}</td>`;
                        html += `<td style="padding: 2px 4px; text-align: center; opacity: 0.8;">${sub.amount.toFixed(1)}</td>`;
                        html += `<td style="padding: 2px 4px; text-align: right; opacity: 0.8;">${priceCell(sub.askPrice, sub.askUnpriced, sub.askPartial, sub.askEstimated)}</td>`;
                        html += `<td style="padding: 2px 4px; text-align: right; opacity: 0.8;">${priceCell(sub.bidPrice, sub.bidUnpriced, sub.bidPartial, sub.bidEstimated)}</td>`;
                        html += '</tr>';
                    }
                }
            }

            html += '</table>';
            html += '</div>';
        }

        // Detailed profit breakdown (only when output has market data)
        if (showProfitSummary) {
            html += '<div style="margin-top: 8px; font-size: 0.85em;">';
            const profitPerAction = profitData.profitPerAction;
            const shown = this._boundCraftHour(profitData);
            const { attr: marksAttr, mark: marks, bound } = this._profitMarks(profitData, simulated);
            const profitColor = bound
                ? config.COLOR_TOOLTIP_INFO
                : profitData.profitPerHour >= 0
                  ? config.COLOR_TOOLTIP_PROFIT
                  : config.COLOR_TOOLTIP_LOSS;
            html += `<div style="color: ${profitColor};"${marksAttr}>Profit: ${bound}${formatKMB(profitPerAction)}/action, ${bound}${formatKMB(shown.profitPerHour)}/hour, ${bound}${formatKMB(shown.profitPerDay)}/day${marks}${shown.mark}</div>`;
            html += artisanSwingLine(profitData);
            html += '</div>';
        }

        return html;
    }

    /**
     * Seconds one opened scroll's buff lasts, from the game's personal buff table.
     * @param {string} itemHrid - Scroll item hrid
     * @returns {number|null} Seconds, or null when the table has no duration for it
     */
    getScrollBuffSeconds(itemHrid) {
        return getScrollBuffSeconds(itemHrid);
    }

    /**
     * Add "All N: <duration>" to a scroll stack's tooltip. Opening a scroll whose buff is
     * active adds its full duration, so the stack lasts count x duration.
     * @param {Element} tooltipElement - Tooltip element
     * @param {string} itemHrid - Item hrid
     */
    injectScrollDuration(tooltipElement, itemHrid) {
        // By category, not name: a translated client shows a different name
        if (dataManager.getItemDetails(itemHrid)?.categoryHrid !== '/item_categories/scroll') return;
        const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');
        if (!tooltipText || tooltipText.querySelector('.market-scroll-duration-injected')) return;
        const count = this.extractItemAmount(tooltipElement);
        if (!(count > 1)) return;
        const seconds = this.getScrollBuffSeconds(itemHrid);
        if (seconds === null) return;
        const div = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
            `All ${count}: ${shortDuration(count * seconds)}`,
            'market-scroll-duration-injected'
        );
        tooltipText.appendChild(div);
    }

    /**
     * Inject expected value display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} evData - Expected value calculation data
     * @param {boolean} isCollectionTooltip - True if this is a collection tooltip
     * @param {number|null} [keyPrice=0] - Gold per key to take off; 0 for a chest with no key, null for a key that cannot be priced
     * @param {string|null} [keyName] - The key's name, for its line
     * @param {boolean} [keyEstimated=false] - The key is costed from materials priced from the game's value map
     */
    injectExpectedValueDisplay(
        tooltipElement,
        evData,
        isCollectionTooltip = false,
        keyPrice = 0,
        keyName = null,
        keyEstimated = false
    ) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        if (tooltipText.querySelector('.market-ev-injected')) {
            return;
        }

        // Create EV display container
        const evDiv = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
            '',
            'market-ev-injected'
        );

        // Build EV display
        let html = '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">';

        // Header
        html += '<div style="font-weight: bold; margin-bottom: 4px;">EXPECTED VALUE</div>';
        html += '<div style="font-size: 0.9em; margin-left: 8px;">';

        // Expected value. Drops nobody can price contributed nothing to the total, so it is a
        // lower bound rather than an estimate — the display says which of the two it is.
        // A figure resting on value-map prices is marked ~, like the price rows (the number is unchanged)
        // `floor`: the real-priced contents alone (the estimated ones are left out), so the figure is a lower bound
        // and carries no "~"; the estimated-drop note stays to say what is left out
        const floor = evData.floor === true;
        const evPrefix = `${evData.isPartial || floor ? '\u2265 ' : ''}${evData.estimatedCount > 0 && !floor ? '~' : ''}`;
        const unpricedNote = `<span style="color: ${config.COLOR_TEXT_SECONDARY}; font-weight: normal;">(${evData.missingCount} drop${evData.missingCount === 1 ? '' : 's'} unpriced)</span>`;
        const estimatedNote = `<span title="~ marks a price estimated from the game value map, not read off a live listing" style="color: ${config.COLOR_TEXT_SECONDARY}; font-weight: normal;">(${evData.estimatedCount} drop${evData.estimatedCount === 1 ? '' : 's'} ${floor ? 'marked ~ not counted' : 'estimated'})</span>`;
        let evSuffix = '';
        if (evData.isPartial) evSuffix += ` ${unpricedNote}`;
        if (floor ? evData.estimatedCount > 0 : !evData.isPartial && evData.estimatedCount > 0)
            evSuffix += ` ${estimatedNote}`;
        // A floor the key takes to zero or below has no net to show: "at least" a negative number says nothing,
        // since the estimated contents it leaves out may be most of the chest
        const netShown = !(floor && evData.expectedValue - (keyPrice ?? 0) <= 0);
        html += `<div style="color: ${config.COLOR_TOOLTIP_PROFIT}; font-weight: bold;">Expected Return: ${evPrefix}${formatTooltipPrice(evData.expectedValue)}${evSuffix}</div>`;
        const keyLabel = keyName ? `Key Cost (${keyName})` : 'Key Cost';
        // A key costed from materials priced from the game's value map is a guess: the cost and every net built on
        // it carry "~", with the reason on the cost line
        const keyGuess = keyEstimated && keyPrice > 0 ? '~' : '';
        const keyGuessTitle = keyGuess
            ? ` title="Costed from crafting materials priced from the game's value map, not from live listings"`
            : '';
        const netPrefix = keyGuess && !evPrefix.includes('~') ? `${evPrefix}~` : evPrefix;
        if (keyPrice === null) {
            // The chest takes a key but neither the market nor the recipe can price it, so no net is shown
            html += `<div style="color: ${config.COLOR_TEXT_SECONDARY};">- ${keyLabel}: no price, net value not shown</div>`;
        } else if (keyPrice > 0) {
            html += `<div style="color: ${config.COLOR_TOOLTIP_LOSS};"${keyGuessTitle}>- ${keyLabel}: ${keyGuess}${formatTooltipPrice(keyPrice)}</div>`;
            if (netShown) {
                html += `<div style="color: ${config.COLOR_TOOLTIP_PROFIT}; font-weight: bold;">Net Value: ${netPrefix}${formatTooltipPrice(evData.expectedValue - keyPrice)}</div>`;
            } else if (evData.expectedValue > 0) {
                html += `<div style="color: ${config.COLOR_TEXT_SECONDARY};">Net Value: not shown, the key costs more than the really priced drops</div>`;
            }
        }

        html += '</div>'; // Close summary section

        // Drop breakdown (if configured to show)
        const showDropsSetting = config.getSettingValue('expectedValue_showDrops', 'All');

        if (showDropsSetting !== 'None' && evData.drops.length > 0) {
            html += '<div style="border-top: 1px solid rgba(255,255,255,0.2); margin: 8px 0;"></div>';

            // Determine how many drops to show
            let dropsToShow = evData.drops;
            let headerLabel = 'All Drops';

            if (showDropsSetting === 'Top 5') {
                dropsToShow = evData.drops.slice(0, 5);
                headerLabel = 'Top 5 Drops';
            } else if (showDropsSetting === 'Top 10') {
                dropsToShow = evData.drops.slice(0, 10);
                headerLabel = 'Top 10 Drops';
            }

            html += `<div style="font-weight: bold; margin-bottom: 4px;">${headerLabel} (${evData.drops.length} total):</div>`;
            html += '<div style="font-size: 0.9em; margin-left: 8px;">';

            // List each drop
            for (const drop of dropsToShow) {
                if (!drop.hasPriceData) {
                    // Show item without price data in gray
                    html += `<div style="color: ${config.COLOR_TEXT_SECONDARY};">• ${drop.itemName} (${formatPercentage(drop.dropRate, 2)}): ${drop.avgCount.toFixed(2)} avg → No price data</div>`;
                } else {
                    // Format drop rate percentage
                    const dropRatePercent = formatPercentage(drop.dropRate, 2);

                    // Show full drop breakdown (formatPercentage already appends '%')
                    // In a floor figure an estimated drop's value is shown with "~" but left out of the totals: the
                    // note beside the return says so once, rather than on each of up to thirty rows
                    const guess = floor && (drop.estimated || drop.estimatedCount > 0) ? '~' : '';
                    html += `<div>• ${drop.itemName} (${dropRatePercent}): ${drop.avgCount.toFixed(2)} avg → ${guess}${formatTooltipPrice(drop.expectedValue)}</div>`;
                }
            }

            html += '</div>'; // Close drops list

            // Show total
            html += '<div style="border-top: 1px solid rgba(255,255,255,0.2); margin: 4px 0;"></div>';
            html += `<div style="font-size: 0.9em; margin-left: 8px; font-weight: bold;">Total from ${evData.drops.length} drops: ${evPrefix}${formatTooltipPrice(evData.expectedValue)}</div>`;
            if (keyPrice > 0 && netShown) {
                html += `<div style="font-size: 0.9em; margin-left: 8px; font-weight: bold;">Net after key: ${netPrefix}${formatTooltipPrice(evData.expectedValue - keyPrice)}</div>`;
            }
        }

        html += '</div>'; // Close main container

        evDiv.innerHTML = html;

        tooltipText.appendChild(evDiv);
    }

    /**
     * Find gathering sources for an item
     * @param {string} itemHrid - Item HRID
     * @returns {Object|null} { soloActions: [...], zoneActions: [...] }
     */
    async findGatheringSources(itemHrid) {
        const gameData = dataManager.getInitClientData();
        if (!gameData || !gameData.actionDetailMap) {
            return null;
        }

        const GATHERING_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];

        const soloActions = [];
        const zoneActions = [];

        // Search through all actions
        for (const [actionHrid, action] of Object.entries(gameData.actionDetailMap)) {
            // Skip non-gathering actions
            if (!GATHERING_TYPES.includes(action.type)) {
                continue;
            }

            // Check if this action produces our item. An item can sit in both tables of one action
            // (Eternal Milk is a 10% regular drop and a 5% rare find on the Eternal Holy Cow), and
            // the two rolls are independent, so the chance and the yield are both tables' together
            let foundInDrop = false;
            let regularRate = 0;
            let rareRate = 0;
            let isSolo = false;

            // Check drop table (both solo and zone actions)
            if (action.dropTable) {
                for (const drop of action.dropTable) {
                    if (drop.itemHrid === itemHrid) {
                        foundInDrop = true;
                        regularRate += drop.dropRate || 0;
                        // Solo gathering has 100% drop rate (dropRate === 1)
                        // Zone gathering has < 100% drop rate
                        isSolo = regularRate >= 1;
                    }
                }
            }

            // Check rare drop table (rare finds - always zone actions)
            if (action.rareDropTable) {
                for (const drop of action.rareDropTable) {
                    if (drop.itemHrid === itemHrid) {
                        foundInDrop = true;
                        rareRate += drop.dropRate || 0;
                    }
                }
            }
            // Solo is decided by the regular table alone; a rare roll only adds to the chance shown
            const dropRate = regularRate + rareRate;

            if (foundInDrop || isSolo) {
                const actionData = {
                    actionHrid,
                    actionName: action.name,
                    dropRate,
                };

                if (isSolo) {
                    soloActions.push(actionData);
                } else {
                    zoneActions.push(actionData);
                }
            }
        }

        // Only return if we found something
        if (soloActions.length === 0 && zoneActions.length === 0) {
            return null;
        }

        // Calculate profit for solo actions
        // Follows the personal-use sell-tax toggle like the skill-page tile does
        for (const action of soloActions) {
            const profitData = await calculateGatheringProfit(action.actionHrid);
            if (profitData) {
                action.excludeSellTax = Boolean(profitData.excludeSellTax);
                action.itemsPerHour = profitData.baseOutputs?.[0]?.itemsPerHour || 0;
                action.hasMissingPrices = Boolean(profitData.hasMissingPrices);
                action.profitPerHour = action.hasMissingPrices ? null : profitData.profitPerHour || 0;
            }
        }

        // Zone rows show items only, which the sell-tax toggle does not change
        // Calculate items/hr for zone actions using calculateGatheringProfit for accuracy
        // (accounts for speed bonuses, gathering quantity bonus, efficiency multiplier, and avg drop amount)
        for (const action of zoneActions) {
            const profitData = await calculateGatheringProfit(action.actionHrid, { keepSellTax: true });
            const output = profitData?.baseOutputs?.find((o) => o.itemHrid === itemHrid);
            // The rare-find roll repeats with efficiency like the rest; its figures are per base action
            const efficiency =
                Number(profitData?.efficiencyMultiplier) > 0 ? Number(profitData.efficiencyMultiplier) : 1;
            const rareFound = (profitData?.bonusRevenue?.bonusDrops || [])
                .filter((drop) => drop.type === 'rare_find' && drop.itemHrid === itemHrid)
                .reduce((sum, drop) => sum + (Number(drop.dropsPerHour) || 0) * efficiency, 0);
            const itemsPerHour = (output?.itemsPerHour ?? 0) + rareFound;

            // For rare drops (< 1%), store items/day instead for better readability
            // For regular drops (>= 1%), store items/hr
            if (action.dropRate < 0.01) {
                action.itemsPerDay = itemsPerHour * 24;
                action.isRareDrop = true;
            } else {
                action.itemsPerHour = itemsPerHour;
                action.isRareDrop = false;
            }
        }

        return { soloActions, zoneActions };
    }

    /**
     * Inject gathering display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} gatheringData - { soloActions: [...], zoneActions: [...] }
     * @param {boolean} isCollectionTooltip - True if collection tooltip
     */
    injectGatheringDisplay(tooltipElement, gatheringData, isCollectionTooltip = false) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        if (tooltipText.querySelector('.market-gathering-injected')) {
            return;
        }

        // Filter out rare drops if setting is disabled
        const showRareDrops = config.getSetting('itemTooltip_gatheringRareDrops');
        let zoneActions = gatheringData.zoneActions;
        if (!showRareDrops) {
            zoneActions = zoneActions.filter((action) => !action.isRareDrop);
        }

        // Skip if no actions to show
        if (gatheringData.soloActions.length === 0 && zoneActions.length === 0) {
            return;
        }

        // Create gathering display container
        const gatheringDiv = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
            '',
            'market-gathering-injected'
        );

        let html = '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">';
        html += '<div style="font-weight: bold; margin-bottom: 4px;">GATHERING</div>';

        // Solo actions section
        if (gatheringData.soloActions.length > 0) {
            html += '<div style="font-size: 0.9em; margin-left: 8px; margin-bottom: 6px;">';
            html += '<div style="font-weight: 500; margin-bottom: 2px;">Solo:</div>';

            for (const action of gatheringData.soloActions) {
                const itemsPerHourStr = action.itemsPerHour ? Math.round(action.itemsPerHour) : '?';
                const profitStr = action.hasMissingPrices
                    ? '-- ⚠'
                    : action.profitPerHour
                      ? formatKMB(Math.round(action.profitPerHour))
                      : '?';
                const profitDayStr = action.hasMissingPrices
                    ? '-- ⚠'
                    : action.profitPerHour
                      ? formatKMB(Math.round(action.profitPerHour * 24))
                      : '?';

                const taxShown = Boolean(action.excludeSellTax) && !action.hasMissingPrices;
                const taxMark = sellTaxMarker(taxShown);
                const taxTitle = taxShown ? ` title="${escapeAttribute(SELL_TAX_EXCLUDED_TOOLTIP)}"` : '';
                html += `<div style="margin-left: 8px;"${taxTitle}>• ${action.actionName}: ${itemsPerHourStr} items/hr | ${profitStr}/hr (${profitDayStr}/day)${taxMark}</div>`;
            }

            html += '</div>';
        }

        // Zone actions section
        if (zoneActions.length > 0) {
            html += '<div style="font-size: 0.9em; margin-left: 8px;">';
            html += '<div style="font-weight: 500; margin-bottom: 2px;">Found in:</div>';

            for (const action of zoneActions) {
                // Use more decimal places for very rare drops (< 0.1%)
                const percentValue = action.dropRate * 100;
                const dropRatePercent = percentValue < 0.1 ? percentValue.toFixed(4) : percentValue.toFixed(1);

                // Show items/day for rare drops (< 1%), items/hr for regular drops
                let itemsDisplay;
                if (action.isRareDrop) {
                    const itemsPerDayStr = action.itemsPerDay ? action.itemsPerDay.toFixed(2) : '?';
                    itemsDisplay = `${itemsPerDayStr} items/day`;
                } else {
                    const itemsPerHourStr = action.itemsPerHour ? Math.round(action.itemsPerHour) : '?';
                    itemsDisplay = `${itemsPerHourStr} items/hr`;
                }

                html += `<div style="margin-left: 8px;">• ${action.actionName}: ${itemsDisplay} (${dropRatePercent}% drop)</div>`;
            }

            html += '</div>';
        }

        html += '</div>'; // Close main container

        gatheringDiv.innerHTML = html;

        tooltipText.appendChild(gatheringDiv);
    }

    /**
     * Inject multi-action profit display into tooltip
     * Shows all profitable actions (craft, coinify, decompose, transmute) with best highlighted
     * @param {Element} tooltipElement - Tooltip element
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {boolean} isCollectionTooltip - True if this is a collection tooltip
     * @param {Object} [options]
     * @param {Object|null} [options.craftProfitData] - The craft profit already computed for
     *   this tooltip (undefined when it was not), reused for the self-use own-use cost
     * @param {Function} [options.isStale] - True once the tooltip has moved to another item
     */
    async injectMultiActionProfitDisplay(
        tooltipElement,
        itemHrid,
        enhancementLevel,
        isCollectionTooltip = false,
        { craftProfitData, isStale = () => false } = {}
    ) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        if (tooltipText.querySelector('.market-multi-action-injected')) {
            return;
        }

        // Collect alchemy profit data (craft profit is shown separately via injectProfitDisplay)
        const allProfits = [];

        // Try alchemy profits (coinify, decompose, transmute). These sale-valued figures also feed the self-use
        // lines, which weigh keeping an output against selling it, so they never follow the sell-tax switch
        const alchemyProfits = alchemyProfitCalculator.calculateAllProfits(itemHrid, enhancementLevel);

        if (config.getSetting('itemTooltip_multiActionProfit')) {
            // The profit lines follow the personal-use switch, as the tooltip's craft profit does: worked a
            // second time only while it is on (and an Iron Cow pays no tax, so its figures are the same)
            const shown =
                config.getSetting('profitCalc_excludeSellTax') && !isIronCowCharacter()
                    ? alchemyProfitCalculator.calculateAllProfits(itemHrid, enhancementLevel, {
                          honorExcludeSellTax: true,
                      })
                    : alchemyProfits;
            if (shown.coinify) {
                allProfits.push(shown.coinify);
            }
            if (shown.decompose) {
                allProfits.push(shown.decompose);
            }
            if (shown.transmute) {
                allProfits.push(shown.transmute);
            }
        }

        // Self-use lines: base items only, like every other own-use figure
        const selfUseLines =
            config.getSetting('itemTooltip_selfUseAlchemy') && enhancementLevel === 0
                ? await this.buildSelfUseAlchemyLines(itemHrid, alchemyProfits, craftProfitData)
                : [];
        if (isStale()) return;

        // If no profitable actions found, return
        if (allProfits.length === 0 && selfUseLines.length === 0) {
            return;
        }

        // A profit with an unpriced output or tea is a floor, not a figure: complete rows sort first
        // by profit, partial rows after them
        const isPartialProfit = (p) => Boolean(p.hasMissingPrices) || (p.unpricedOutputs?.length ?? 0) > 0;

        // The Retransmute line under Transmute: worked from the same sale-valued transmute result (never the
        // personal-use one) under the same best catalyst and tea as the Transmute line, so it reads as Transmute
        // with the outputs transmuted again; absent unless that beats selling them. The alchemy panel's own
        // figure uses the equipped setup instead, which read lower than Transmute whenever no catalyst was slotted.
        const retransmute =
            config.getSetting('itemTooltip_multiActionProfit') && config.getSetting(RETRANSMUTE_SETTING)
                ? this.buildRetransmuteTooltipFigure(alchemyProfits?.transmute ?? null)
                : null;

        const buyers = config.getSetting('itemTooltip_multiActionProfit')
            ? this.buildBuyersFigures(allProfits, alchemyProfits?.transmute ?? null, retransmute)
            : {};
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid;
        const buyersHTML = (figure, listedPerHour) => {
            const note = buyersNote(figure ?? null, listedPerHour, nameOf);
            if (!note) return '';
            const isLoss = figure.missing.length === 0 && figure.perHour < 0;
            const color = isLoss ? ` style="color: ${config.COLOR_TOOLTIP_LOSS};"` : '';
            return `, <span class="mwi-to-buyers"${color} title="${escapeAttribute(note.title)}">${escapeAttribute(note.text)}</span>`;
        };

        // Check if item is craftable (has a production action)
        const isCraftable = profitCalculator.findProductionAction(itemHrid) !== null;

        // Create profit display container
        const profitDiv = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
            '',
            'market-multi-action-injected'
        );

        // An hourly figure as printed: what the market lets it run at, with the word for what holds it
        const hourText = (bound, mark = '') => {
            if (bound.supply?.rare) return bound.supply.label;
            const held = bound.supply ? ` (${bound.supply.label})` : '';
            return `${mark}${formatKMB(bound.perHour)}/hr${held}`;
        };
        const supplyTitle = (bound) => (bound.supply ? bound.supply.detail : '');
        const rowDetail = (bound, note) => [supplyTitle(bound), note].filter(Boolean).join('\n');
        // The buyers figure is bounded as the row it sits on is, so the two compare like for like
        const buyersBounded = (figure, listed) => {
            if (!figure?.result) return buyersHTML(figure, listed.perHour);
            const bound = boundResultHour(figure.result, { plan: figure.plan, perHour: figure.perHour });
            if (listed.perHour === null || bound.perHour === null) return '';
            return buyersHTML({ ...figure, perHour: bound.perHour }, listed.perHour);
        };

        // Each row on the catalyst that earns most once the market's supply of it is counted
        const onCatalysts = (listed) =>
            boundOnCatalysts({
                actionType: listed.actionType,
                first: listed,
                catalystOf: (result) => result.winningCatalystHrid || null,
                on: (catalystHrid) =>
                    this.alchemyResultOnCatalyst(
                        itemHrid,
                        enhancementLevel,
                        listed.actionType,
                        catalystHrid,
                        listed.excludeSellTax
                    ),
                boundOf: (result) => boundResultHour(result),
            });

        const sameCharacter = characterGuard();
        // The Retransmute note's second solve, kept for this tooltip's redraws only
        const usualSolve = {};
        const render = () => {
            const picks = allProfits.map(onCatalysts);
            const bounds = new Map(picks.map((best) => [best.pick, best.bound]));
            const notes = new Map(
                picks
                    .filter((best) => best.instead)
                    .map((best) => [best.pick, catalystNote(best.pick.winningCatalystHrid || null, best.instead)])
            );
            // The Retransmute line's own catalyst may run short where the Transmute row's does not
            const retried = retransmute
                ? boundOnCatalysts({
                      actionType: 'transmute',
                      first: retransmute,
                      catalystOf: (figure) => figure.plain.winningCatalystHrid || null,
                      on: (catalystHrid) =>
                          this.buildRetransmuteTooltipFigure(
                              this.alchemyResultOnCatalyst(itemHrid, enhancementLevel, 'transmute', catalystHrid, false)
                          ),
                      boundOf: (figure) => boundResultHour(figure.plain, { plan: figure.plan }),
                  })
                : null;
            const looped = retried?.pick ?? null;
            const toBuyers =
                retried?.instead || picks.some((best) => best.instead)
                    ? this.buildBuyersFigures(
                          picks.map((best) => best.pick),
                          alchemyProfits?.transmute ?? null,
                          looped
                      )
                    : buyers;
            const rare = (p) => Number(Boolean(bounds.get(p).supply?.rare));
            // Ranked by what can be had: a rarely sold row never leads
            const rows = picks
                .map((best) => best.pick)
                .sort(
                    (a, b) =>
                        Number(isPartialProfit(a)) - Number(isPartialProfit(b)) ||
                        rare(a) - rare(b) ||
                        (bounds.get(b).perHour ?? 0) - (bounds.get(a).perHour ?? 0)
                );

            // Build display
            let html = '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">';

            // Show heading based on whether item is craftable
            const heading =
                allProfits.length === 0 ? 'Self-use alchemy:' : isCraftable ? 'Alternative Actions:' : 'Profits:';
            html += `<div style="font-weight: bold; margin-bottom: 4px;">${heading}</div>`;
            html += '<div style="font-size: 0.9em; margin-left: 8px;">';

            for (const profit of rows) {
                const bound = bounds.get(profit);
                const label = profit.actionType.charAt(0).toUpperCase() + profit.actionType.slice(1);
                const color = profit.profitPerHour >= 0 ? config.COLOR_TOOLTIP_INFO : config.COLOR_TOOLTIP_LOSS;
                const taxMark = sellTaxMarker(profit.excludeSellTax);
                const taxTitle = profit.excludeSellTax ? ` title="${escapeAttribute(SELL_TAX_EXCLUDED_TOOLTIP)}"` : '';
                // The per-action figure comes from the same incomplete total, so it carries the same mark
                let boundMark = '';
                if (isPartialProfit(profit)) {
                    // An unpriced output counts as 0 revenue (a floor); an unpriced tea counts as 0 cost (a ceiling);
                    // with both, no bound holds
                    const missingOutput = (profit.unpricedOutputs?.length ?? 0) > 0;
                    const missingTea = Boolean(profit.hasMissingPrices);
                    const [mark, note, title] =
                        missingOutput && missingTea
                            ? [
                                  '~ ',
                                  'unpriced output and tea',
                                  'An output and a tea have no market price, so this is rough',
                              ]
                            : missingTea
                              ? ['≤ ', 'unpriced tea', 'A tea has no market price, so its cost is left out: a ceiling']
                              : ['≥ ', 'unpriced output', 'An output has no market price, so this is a floor'];
                    boundMark = mark;
                    const fullTitle = [
                        profit.excludeSellTax ? `${title}. ${SELL_TAX_EXCLUDED_TOOLTIP}` : title,
                        rowDetail(bound, notes.get(profit)),
                    ]
                        .filter(Boolean)
                        .join('\n');
                    html += `<div style="color: ${color};" title="${escapeAttribute(fullTitle)}">• ${label}: ${hourText(bound, mark)}${taxMark} (${note})`;
                } else {
                    const held = [
                        profit.excludeSellTax ? SELL_TAX_EXCLUDED_TOOLTIP : '',
                        rowDetail(bound, notes.get(profit)),
                    ]
                        .filter(Boolean)
                        .join('\n');
                    const rowTitle = held ? ` title="${escapeAttribute(held)}"` : taxTitle;
                    html += `<div style="color: ${color};"${rowTitle}>• ${label}: ${hourText(bound)}${taxMark}`;
                }

                // Show profit per action for alchemy actions
                if (profit.profitPerAction !== undefined) {
                    const perActionColor = profit.profitPerAction >= 0 ? 'inherit' : config.COLOR_TOOLTIP_LOSS;
                    html += ` <span style="opacity: 0.7; color: ${perActionColor};">(${boundMark}${formatKMB(profit.profitPerAction)}/action)</span>`;
                }

                // After the per-action figure, which belongs to the listed price
                html += buyersBounded(toBuyers[profit.actionType], bound);

                // Show item icons for the winning catalyst and/or tea (silence = no modifiers needed)
                if (profit.winningCatalystHrid || profit.winningTeaUsed) {
                    const spriteUrl = getItemsSpriteUrl();
                    if (spriteUrl) {
                        html += ` <span style="display:inline-flex;align-items:center;gap:2px;vertical-align:middle;">`;
                        if (profit.winningCatalystHrid) {
                            const slug = profit.winningCatalystHrid.split('/').pop();
                            html += `<svg role="img" style="width:14px;height:14px;"><use href="${spriteUrl}#${slug}"></use></svg>`;
                        }
                        if (profit.winningTeaUsed) {
                            html += `<svg role="img" style="width:14px;height:14px;"><use href="${spriteUrl}#catalytic_tea"></use></svg>`;
                        }
                        html += `</span>`;
                    }
                }

                html += '</div>';

                const estimate = estimatedPriceNote(profit, nameOf);
                if (estimate) {
                    html += `<div style="opacity: 0.7; font-size: 0.9em; margin-left: 10px;" title="${escapeAttribute(estimate.title)}">${escapeAttribute(estimate.text)}</div>`;
                }

                if (sameCharacter()) html += alchemyUsualNote(profit);

                const again = looped && profit.actionType === 'transmute' ? retried.bound : null;
                // Two rows printing the same hourly figure say nothing the first does not
                const sameText = again && hourText(again) === hourText(bound);
                // Retransmuting that the market leaves no better than selling every output is not offered
                // ...nor one under the figure of a Transmute row that moved to another catalyst
                const beaten =
                    again &&
                    (again.supply || bound.supply) &&
                    (again.perHour ?? -Infinity) <=
                        ((notes.has(profit) || retried.instead ? bound : boundResultHour(looped.plain)).perHour ??
                            -Infinity);
                if (again && !sameText && !beaten) {
                    const color = looped.perHour >= 0 ? config.COLOR_TOOLTIP_INFO : config.COLOR_TOOLTIP_LOSS;
                    const perActionColor = looped.perAction >= 0 ? 'inherit' : config.COLOR_TOOLTIP_LOSS;
                    // The mark follows the equipped result's own missing prices (an unpriced tea the optimized row drops
                    // still counts here), or a chain book with no real order (a floor)
                    const plainOutput = (looped.plain.unpricedOutputs?.length ?? 0) > 0;
                    const plainTea = Boolean(looped.plain.hasMissingPrices);
                    const [mark, warning] =
                        plainOutput && plainTea
                            ? ['~ ', 'An output and a tea have no market price, so this is rough.']
                            : plainTea
                              ? ['≤ ', 'A tea has no market price, so its cost is left out: a ceiling.']
                              : plainOutput
                                ? ['≥ ', 'An output has no market price, so this is a floor.']
                                : looped.partial
                                  ? ['≥ ', 'Some outputs have no market price, so this is rough or a floor.']
                                  : ['', ''];
                    const swapped = retried.instead
                        ? catalystNote(looped.plain.winningCatalystHrid || null, retried.instead)
                        : '';
                    const title = [looped.title, warning, supplyTitle(again), swapped].filter(Boolean).join('\n');
                    html += `<div style="color: ${color};" title="${escapeAttribute(title)}">• Retransmute: ${hourText(again, mark)}`;
                    html += ` <span style="opacity: 0.7; color: ${perActionColor};">(${mark}${formatKMB(looped.perAction)}/action)</span>`;
                    html += buyersBounded(toBuyers.retransmute, again);
                    html += '</div>';
                    if (sameCharacter()) html += retransmuteUsualNote(looped, usualSolve);
                }
            }

            // An untradable cape has no market: say that its figure, and the other capes it can return, are assumed
            for (const note of assumedCapeNotes(allProfits, itemHrid)) {
                html += `<div style="opacity: 0.6; font-size: 0.9em; margin-top: 2px;">${note}</div>`;
            }

            for (const line of selfUseLines) {
                if (line.kind === 'note') {
                    html += `<div style="opacity: 0.6; font-size: 0.9em; margin-top: 2px;">${line.text}</div>`;
                    continue;
                }
                // Where the market cannot supply the catalyst, the line is the setup that earns more without it
                const best = line.onCatalyst
                    ? boundOnCatalysts({
                          actionType: line.actionType,
                          first: line,
                          catalystOf: (one) => one.catalystHrid,
                          on: line.onCatalyst,
                          boundOf: (one) => boundHeldHour(one.hour),
                      })
                    : null;
                const used = best?.pick ?? line;
                const bound = best ? best.bound : line.hour ? boundHeldHour(line.hour) : null;
                const shown = bound ? { ...used, ...used.print(bound) } : used;
                const swapped = best?.instead ? catalystNote(used.catalystHrid, best.instead) : '';
                const held = [bound?.supply?.detail, bound?.buysCopies ? BOUGHT_COPIES_NOTE : '', swapped]
                    .filter(Boolean)
                    .map((part) => `\n${escapeAttribute(part)}`)
                    .join('');
                html += `<div style="color: ${shown.color};" title="${selfUseTitle()}${held}">• ${shown.text}`;
                if (shown.detail) {
                    html += ` <span style="opacity: 0.7;">${shown.detail}</span>`;
                }
                html += '</div>';
                if (line.note) {
                    html += `<div style="opacity: 0.7; margin-left: 10px;">${line.note}</div>`;
                }
            }
            if (selfUseLines.length > 0) {
                html += `<div style="opacity: 0.6; font-size: 0.9em; margin-top: 2px;">${selfUseFootnote()}</div>`;
            }

            html += '</div>';

            html += '</div>';

            return html;
        };

        profitDiv.innerHTML = render();
        tooltipText.appendChild(profitDiv);

        const figures = allProfits.map((result) => ({ result }));
        if (retransmute) figures.push({ result: retransmute.plain, plan: retransmute.plan });
        const selfUseItems = selfUseLines.flatMap((line) =>
            line.hour ? [{ itemHrid: line.hour.itemHrid }, ...line.hour.sells, ...line.hour.buys] : []
        );
        // The catalysts a short one would be swapped for
        for (const line of selfUseLines) {
            if (!line.actionType) continue;
            for (const hrid of otherCatalysts(line.actionType, null)) if (hrid) selfUseItems.push({ itemHrid: hrid });
        }
        const items = [...volumeItemsOf(figures), ...selfUseItems];
        this.warmVolumes(tooltipElement, profitDiv, items, () => {
            profitDiv.innerHTML = render();
        });
    }

    /**
     * One alchemy action on this item with only one catalyst (or none), as the tooltip's rows are worked out.
     * @param {string} itemHrid
     * @param {number} level
     * @param {string} actionType
     * @param {string|null} catalystHrid
     * @param {boolean} excludeSellTax - Whether the row follows the personal-use switch
     * @returns {Object|null}
     */
    alchemyResultOnCatalyst(itemHrid, level, actionType, catalystHrid, excludeSellTax) {
        const options = excludeSellTax ? { honorExcludeSellTax: true } : {};
        const calc = alchemyProfitCalculator;
        return calc.restrictedToCatalyst(catalystHrid, () => {
            if (actionType === 'coinify') {
                return calc.calculateCoinifyProfit(itemHrid, level, false, null, null, null, null, options);
            }
            if (actionType === 'decompose') {
                return calc.calculateDecomposeProfit(itemHrid, level, false, null, null, null, null, options);
            }
            return calc.calculateTransmuteProfit(itemHrid, false, null, null, null, level, null, options);
        });
    }

    /**
     * The figures of the tooltip's Retransmute line: the transmute with its outputs transmuted again where that beats
     * selling them, per hour of the clock and per transmute (the extra ones counted as transmutes too). Null (no line)
     * when there is no figure, or it does not beat the plain transmute.
     * @param {Object|null|undefined} plain - The sale-valued transmute result the Transmute line shows (best catalyst and tea)
     * @returns {{perHour: number, perAction: number, partial: boolean, title: string, plain: Object}|null}
     */
    buildRetransmuteTooltipFigure(plain) {
        if (!plain) return null;
        try {
            // No setup: the plain result's own winning catalyst and tea
            const result = retransmuteClockPlan(plain, {});
            if (result?.status !== 'ok' || !result.differs) return null;
            if (!Number.isFinite(result.clockPerHour) || !Number.isFinite(result.clockPerAction)) return null;
            return {
                perHour: result.clockPerHour,
                perAction: result.clockPerAction,
                partial: Boolean(result.partial),
                title: `${describeRetransmutePolicy(result)}\nPer action: per transmute, the extra ones counted too.`,
                plain,
                plan: result,
            };
        } catch (error) {
            console.error('[TooltipPrices] Retransmute figure failed:', error);
            return null;
        }
    }

    /**
     * What the tooltip's Decompose, Transmute and Retransmute rows give when everything is sold straight to buyers.
     * One more calculator run per row drawn, and none at all where the figures say nothing: the pricing mode already
     * sells to buyers, or an Iron Cow, who cannot sell on the market.
     * @param {Array<Object>} profits - The calculator results the rows show
     * @param {Object|null} saleTransmute - The sale-valued transmute the Retransmute row was worked out from
     * @param {Object|null} retransmute - That row's figures, null when there is no such row
     * @returns {{decompose?: Object, transmute?: Object, retransmute?: Object}} See {@link buyersNote}
     */
    buildBuyersFigures(profits, saleTransmute, retransmute) {
        const figures = {};
        if (isIronCowCharacter() || currentPricingSideChoice('sell') === 'instant') return figures;
        try {
            for (const profit of profits) {
                if (profit.actionType !== 'decompose' && profit.actionType !== 'transmute') continue;
                // The same tax rule as the row, so only the sell side differs between the two figures
                const result = alchemyProfitCalculator.resultAtBuyersPrices(profit, {
                    honorExcludeSellTax: Boolean(profit.excludeSellTax),
                });
                if (!result) continue;
                figures[profit.actionType] = {
                    ...readBuyers(result),
                    perHour: result.profitPerHour,
                    excludeSellTax: Boolean(result.excludeSellTax),
                    result,
                };
                if (!retransmute || profit.actionType !== 'transmute') continue;

                // The Retransmute row is always sale-valued, whatever the Transmute row does about tax
                const plain = profit.excludeSellTax
                    ? alchemyProfitCalculator.resultAtBuyersPrices(saleTransmute)
                    : result;
                if (!plain) continue;
                const read = readBuyers(plain);
                if (read.missing.length > 0) {
                    figures.retransmute = { ...read, perHour: plain.profitPerHour, result: plain };
                    continue;
                }
                // Worked out again rather than priced on the listed plan: what is worth another try depends on the bids
                const plan = alchemyProfitCalculator.atBuyersPrices(() =>
                    retransmuteClockPlan(plain, {}, { sellSide: 'bid' })
                );
                if (plan?.status !== 'ok') continue;
                figures.retransmute = {
                    ...read,
                    floor: read.floor || Boolean(plan.partial),
                    perHour: plan.differs ? plan.clockPerHour : plain.profitPerHour,
                    result: plain,
                    plan: plan.differs ? plan : null,
                };
            }
        } catch (error) {
            console.error('[TooltipPrices] Figures for selling to buyers failed:', error);
        }
        return figures;
    }

    /**
     * The self-use alchemy lines for one base item: decompose once, the whole
     * decompose chain, and transmuting a held copy. Each is built only where
     * the matching calculator result exists.
     * @param {string} itemHrid
     * @param {Object} alchemyProfits - From `calculateAllProfits(itemHrid, 0)`
     * @param {Object|null|undefined} craftProfitData - Craft profit already computed, if any
     * @returns {Promise<Array<{text: string, color: string, detail?: string, note?: string}>>}
     */
    async buildSelfUseAlchemyLines(itemHrid, alchemyProfits, craftProfitData) {
        const lines = [];
        try {
            const env = await this.buildSelfUseEnv();
            const { shopSources, pricing, keepTag, candidatesFor } = env;
            const itemDetails = dataManager.getItemDetails(itemHrid);
            const decompose = alchemyProfits?.decompose;
            const lineColor = (value) => (value >= 0 ? config.COLOR_TOOLTIP_INFO : config.COLOR_TOOLTIP_LOSS);
            const unpricedTag = (partly, optimized = true) => {
                if (!partly) return '';
                return optimized ? ', partly unpriced' : ', partly unpriced, setup not optimized';
            };

            if (decompose && itemDetails) {
                const { ownUseCost, chain } = await this.computeSelfUseChain(itemHrid, env, decompose, craftProfitData);
                // Where making it is cheaper the lines charge that, so what the market supplies does not limit them
                const { make, buy } = await this.selfUseCostSources(itemHrid, decompose, craftProfitData);
                const made = make !== null && (buy === null || make < buy);
                const supplied = (hour) => (made ? { ...hour, used: 0 } : hour);

                const stepLine = (pick) => {
                    const step = pick?.evaluation;
                    if (!step) return null;
                    const lowerBound = step.partlyUnpriced ? '≥' : '';
                    // Charged at what one costs to get, so no buy premium on top
                    return {
                        hour: supplied(this.selfUseHour(itemHrid, pick.result, step)),
                        catalystHrid: pick.result.winningCatalystHrid || null,
                        print: (bound) => ({
                            text: `Decompose (${keepTag(step.kept)}): ${selfUseHourText(bound, lowerBound)}`,
                            color: step.partlyUnpriced ? config.COLOR_TOOLTIP_INFO : lineColor(bound.perHour ?? 0),
                        }),
                        detail: `(${lowerBound}${formatKMB(step.netPerAction)}/action${unpricedTag(step.partlyUnpriced, pick.optimized)})`,
                    };
                };
                const stepOn = this.selfUseOnCatalysts(
                    'decompose',
                    candidatesFor('decompose', itemHrid, () => decompose),
                    (result) => selfUseDecompose(result, itemDetails, { ...pricing, ownUseCost }),
                    stepLine
                );
                if (stepOn) lines.push(stepOn);

                // A chain that yields no gear is the one-step line again; say it once
                if (chain && chain.collected.length > 0) {
                    const names = chain.collected
                        .map(({ itemHrid: hrid }) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop())
                        .join(', ');
                    const time = timeReadable(chain.seconds);
                    if (chain.net !== null) {
                        const text = `Full decompose chain (${keepTag(chain.kept)}): ${chain.partial ? '≥' : ''}${formatKMB(chain.net)}/item`;
                        const crate = chain.partial ? ', a bonus crate partly unpriced' : '';
                        lines.push({
                            hour: supplied(this.selfUseChainHour(itemHrid, chain)),
                            print: (bound) => ({
                                text,
                                detail: `(${time}, ${selfUseHourText(bound, chain.partial ? '≥' : '')}${crate})`,
                                color: lineColor(chain.net),
                            }),
                            note: `collects ${names}`,
                        });
                    } else {
                        // Some step or output has no price: show what is known, not a net
                        // that silently leaves a branch out
                        lines.push({
                            text:
                                `Full decompose chain (${keepTag(chain.kept)}): materials ≥${formatKMB(chain.terminalValue)} ` +
                                `vs cost ${formatKMB(chain.cost)}`,
                            detail: `(${time}, partly unpriced, setup not optimized)`,
                            note: `collects ${names}`,
                            color: config.COLOR_TOOLTIP_INFO,
                        });
                    }
                }
            }

            const transmute = alchemyProfits?.transmute;
            if (transmute && itemDetails) {
                const sellPrice = getItemPrice(itemHrid, { context: 'profit', side: 'sell' });
                const heldLine = (pick) => {
                    const held = pick?.evaluation;
                    if (!held) return null;
                    const lowerBound = held.partlyUnpriced ? '≥' : '';
                    const hour = this.selfUseHour(itemHrid, pick.result, held);
                    hour.premium = copyPremium(itemHrid, held.inputValue);
                    return {
                        hour,
                        catalystHrid: pick.result.winningCatalystHrid || null,
                        print: (bound) => ({
                            text: `Transmute held item (${keepTag(held.kept)}): ${selfUseHourText(bound, lowerBound)}`,
                            color: held.partlyUnpriced ? config.COLOR_TOOLTIP_INFO : lineColor(bound.perHour ?? 0),
                        }),
                        detail: `(${lowerBound}${formatKMB(held.netPerAction)}/action${unpricedTag(held.partlyUnpriced, pick.optimized)})`,
                    };
                };
                const heldOn = this.selfUseOnCatalysts(
                    'transmute',
                    candidatesFor('transmute', itemHrid, () => transmute),
                    (result) => selfUseTransmuteHeld(result, itemDetails, { ...pricing, sellPrice }),
                    heldLine
                );
                if (heldOn) lines.push(heldOn);
            }
            if (lines.length > 0) {
                for (const [hrid, shop] of shopSources) {
                    const name = dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
                    lines.push({
                        kind: 'note',
                        text: `${name} valued at its Labyrinth Shop conversion (${shop.sourceItemName}), not a market price.`,
                    });
                }
            }
        } catch (error) {
            console.error('[TooltipPrices] Self-use alchemy lines failed:', error);
        }
        return lines;
    }

    /**
     * What a self-use step's hour takes from the market and sells, kept outputs aside, for {@link boundHeldHour}.
     * @param {string} itemHrid - The item put through
     * @param {Object} result - The calculator result the step ran on
     * @param {Object} step - Its self-use evaluation (`netPerHour`, `kept`)
     * @returns {Object}
     */
    selfUseHour(itemHrid, result, step) {
        const traded = tradedByResult(result);
        const kept = new Set(step.kept || []);
        const others = (entry) => entry.itemHrid !== itemHrid;
        return {
            full: step.netPerHour,
            itemHrid,
            used: traded.used,
            sells: traded.sells.filter((entry) => others(entry) && !kept.has(entry.itemHrid)),
            buys: traded.buys.filter(others),
        };
    }

    /**
     * The best setup's self-use line, able to be worked out again on another catalyst.
     * @param {string} actionType
     * @param {Array<Object>} candidates - The item's setups
     * @param {Function} evaluate - A setup's self-use figure
     * @param {(pick: Object|null) => Object|null} lineOf - The line for a chosen setup
     * @returns {Object|null}
     */
    selfUseOnCatalysts(actionType, candidates, evaluate, lineOf) {
        const best = lineOf(bestSelfUseCandidate(candidates, evaluate, 'netPerHour'));
        if (!best) return null;
        const onCatalyst = (catalystHrid) => {
            const others = candidates.filter((result) => (result.winningCatalystHrid || null) === catalystHrid);
            const line = lineOf(bestSelfUseCandidate(others, evaluate, 'netPerHour'));
            return line ? { ...line, actionType, onCatalyst } : null;
        };
        return { ...best, actionType, onCatalyst };
    }

    /** As {@link selfUseHour} for the whole decompose chain: one top item takes `chain.seconds` */
    selfUseChainHour(itemHrid, chain) {
        const items = chain.seconds > 0 ? 3600 / chain.seconds : 0;
        const kept = new Set(chain.kept || []);
        return {
            full: chain.netPerHour,
            itemHrid,
            used: items,
            sells: (chain.terminals || [])
                .filter((out) => !kept.has(out.itemHrid))
                .map((out) => ({
                    itemHrid: out.itemHrid,
                    unitsPerHour: out.expected * items,
                    revenuePerHour: (out.value ?? 0) * items,
                })),
            buys: [],
        };
    }

    /**
     * The pricing every self-use alchemy figure shares: output buy and sell resolvers, the keep list,
     * the candidate-setup lookup, and the tag naming what a figure keeps. Built once per tooltip.
     * @returns {Promise<{shopSources: Map, pricing: Object, keepTag: Function, candidatesFor: Function}>}
     */
    async buildSelfUseEnv() {
        // A shop-only output (Labyrinth Tokens) has no market price; the calculator values it
        // through a shop conversion, and the same figure stands in here. Untaxed: a shop
        // conversion has no market tax.
        // Shop-derived figures are named on the tooltip, not passed off as market prices
        const shopSources = new Map();
        const priceOf = (hrid) => {
            const market = getItemPrice(hrid, { context: 'profit', side: 'buy' });
            if (market != null) return market;
            const shop = getAlchemyOutputShopValue(hrid, { side: 'buy' });
            if (!shop) return null;
            shopSources.set(hrid, shop);
            return shop.valuePerUnit;
        };
        // A crate with no order book is worth its contents, untaxed at the buy side — the
        // calculator's crate figure is the taxed container EV. Contents go through the
        // buy-side resolver so coin, dungeon tokens and cowbells keep their special values.
        const crateValues = new Map();
        const containerValue = (hrid) => {
            if (!crateValues.has(hrid)) {
                crateValues.set(
                    hrid,
                    untaxedContainerValue(hrid, {
                        containerDrops: (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null,
                        priceOf: (h) => expectedValueCalculator.resolveBuySideValue?.(h)?.value ?? priceOf(h),
                    })
                );
            }
            return crateValues.get(hrid);
        };

        // An output not on the keep list is sold: the bid after the character-aware tax,
        // the seller's figure every taxed line uses. A shop-only output is converted and
        // the conversion sold, taxed like the calculator's own figure.
        const sellOf = (hrid) => {
            const market = getItemPrice(hrid, { context: 'profit', side: 'sell' });
            if (market != null) return calculatePriceAfterTax(market);
            const shop = getAlchemyOutputShopValue(hrid, { side: 'sell' });
            if (!shop) return null;
            shopSources.set(hrid, shop);
            return calculateValueAfterTax(shop.valuePerUnit);
        };
        // An unwanted crate with no order book: its contents sold, each after its own tax
        // (coin, dungeon tokens and cowbells through the sell-side resolver's special values)
        const soldCrateValues = new Map();
        const sellContainerValue = (hrid) => {
            if (!soldCrateValues.has(hrid)) {
                soldCrateValues.set(
                    hrid,
                    untaxedContainerValue(hrid, {
                        containerDrops: (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null,
                        priceOf: (h) => {
                            const resolved = expectedValueCalculator.resolveSellSideValue?.(h);
                            if (resolved && Number.isFinite(resolved.value)) {
                                return resolved.needsTax ? calculatePriceAfterTax(resolved.value) : resolved.value;
                            }
                            return sellOf(h);
                        },
                    })
                );
            }
            return soldCrateValues.get(hrid);
        };
        // With nothing marked, nothing but a transmute's self-return is kept
        const wanted = await selfUseWanted.getSet();
        const pricing = {
            priceOf,
            containerValue,
            isWanted: (hrid) => isKeptForSelfUse(hrid, wanted),
            sellOf,
            sellContainerValue,
        };
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
        // "self-use, keep Frenzy" / "self-use, sell outputs": which outputs the figure keeps
        const keepTag = (kept) => {
            const list = Array.isArray(kept) ? kept : [];
            if (list.length === 0) return 'self-use, sell outputs';
            const names = list.slice(0, SELF_USE_KEEP_NAMES).map(nameOf).join(', ');
            const more = list.length > SELF_USE_KEEP_NAMES ? ` +${list.length - SELF_USE_KEEP_NAMES} more` : '';
            return `self-use, keep ${names}${more}`;
        };

        // The calculator picks its catalyst/tea for the taxed sell-side profit. Each self-use
        // line scores every candidate it weighs on its own objective instead; the seller's
        // result stands in only when the calculator offers no candidate list.
        // Cached per tooltip, since the chain can reach the same gear by more than one branch.
        const candidateCache = new Map();
        const candidatesFor = (actionType, hrid, sellerPick) => {
            const key = `${actionType}|${hrid}`;
            if (!candidateCache.has(key)) {
                const listed = alchemyProfitCalculator.calculateCandidateResults?.(actionType, hrid) ?? [];
                candidateCache.set(key, listed.length > 0 ? listed : [sellerPick()].filter(Boolean));
            }
            return candidateCache.get(key);
        };
        return { shopSources, pricing, keepTag, candidatesFor };
    }

    /**
     * The tooltip's full decompose chain for one base item: every step's setup picked jointly for the
     * chain's gold per hour (see {@link solveSelfUseChainByRate}), the top item charged at its own-use cost, outputs valued under the self-use
     * pricing. The one place that arithmetic lives; the tooltip line and the Best Items own-stock sort both read it.
     * @param {string} itemHrid
     * @param {Object} env - From {@link buildSelfUseEnv}
     * @param {Object} decompose - The item's decompose calculator result
     * @param {Object|null|undefined} craftProfitData - Craft profit already computed, if any
     * @returns {Promise<{ownUseCost: number|null, chain: Object|null, topStep: Object|null}>} `chain` is
     *   selfUseDecomposeChain's result; `topStep` the calculator result the item's own step runs on
     */
    async computeSelfUseChain(itemHrid, env, decompose, craftProfitData) {
        const { pricing, candidatesFor } = env;
        const ownUseCost = await this.selfUseOwnUseCost(itemHrid, decompose, craftProfitData);
        // Each chain step picks its own candidate, scored by what the chain below it is
        // worth: the gear a step yields is decomposed further, never kept, so its market
        // price would be the wrong objective. Children are settled first (memoized), and
        // a step is scored per item reaching it with its input cost left at 0, the same
        // under every candidate. A step whose sub-chain cannot be priced falls back to
        // scoring its own outputs.
        const chainDeps = {
            getItemDetails: (hrid) => dataManager.getItemDetails(hrid),
            isChainable: (hrid) => {
                const details = dataManager.getItemDetails(hrid);
                return Boolean(details?.equipmentDetail && details.alchemyDetail?.decomposeItems?.length);
            },
            ...pricing,
        };
        // The /hr figure is the whole chain's gold per hour, so every step's setup is picked jointly for it,
        // by the selector the Best Items chain table uses (this chain keeps its own self-use pricing and
        // own-use cost). Where that cannot run (no own-use cost, a cycle, the depth cap, a step with an
        // unpriced output) each step falls back to the per-item pick below.
        const joint = this.solveSelfUseChainByRate(itemHrid, decompose, ownUseCost, chainDeps, candidatesFor);
        if (joint) {
            const chain = selfUseDecomposeChain(itemHrid, {
                ...chainDeps,
                getDecompose: (hrid) => joint.selection.get(hrid) ?? null,
                ownUseCost,
            });
            return { ownUseCost, chain, topStep: joint.selection.get(itemHrid) ?? null };
        }
        const chainSteps = new Map();
        const bestChainStep = (hrid) => {
            if (!chainSteps.has(hrid)) {
                // Placeholder first, so a cycle back to this step reads as unknown, not a loop
                chainSteps.set(hrid, null);
                const details = dataManager.getItemDetails(hrid);
                const candidates = candidatesFor('decompose', hrid, () =>
                    hrid === itemHrid ? decompose : alchemyProfitCalculator.calculateDecomposeProfit(hrid)
                );
                const pick =
                    bestSelfUseCandidate(
                        candidates,
                        (result) =>
                            selfUseDecomposeChain(hrid, {
                                ...chainDeps,
                                getDecompose: (h) => (h === hrid ? result : bestChainStep(h)),
                                ownUseCost: 0,
                            }),
                        'net'
                    ) ??
                    bestSelfUseCandidate(
                        candidates,
                        (result) => selfUseDecompose(result, details, { ...pricing, ownUseCost: 0 }),
                        'netPerAction'
                    );
                chainSteps.set(hrid, pick?.result ?? null);
            }
            return chainSteps.get(hrid);
        };
        const chain = selfUseDecomposeChain(itemHrid, {
            ...chainDeps,
            getDecompose: bestChainStep,
            ownUseCost,
        });
        // The setup the top step settled on, for a caller that shows its catalyst
        return { ownUseCost, chain, topStep: chainSteps.get(itemHrid) ?? null };
    }

    /**
     * Every chain step's setup, picked jointly for the whole chain's gold per hour
     * ({@link maximizeChainRatio}, the selector the Best Items chain table runs) under the tooltip's own
     * self-use pricing: its keep list, and the top item charged at its own-use cost.
     * @param {string} itemHrid
     * @param {Object} decompose - The item's decompose calculator result (the seller's pick)
     * @param {number|null} ownUseCost - The top item's own-use cost
     * @param {Object} chainDeps - Pricing and chain deps as {@link selfUseDecomposeChain} takes them
     * @param {Function} candidatesFor - From {@link buildSelfUseEnv}
     * @returns {{selection: Map<string, Object>}|null} Null when the pick cannot run
     */
    solveSelfUseChainByRate(itemHrid, decompose, ownUseCost, chainDeps, candidatesFor) {
        const rootCost = Number(ownUseCost);
        if (ownUseCost === null || ownUseCost === undefined || !Number.isFinite(rootCost)) return null;
        const outputsOf = (hrid) => dataManager.getItemDetails(hrid)?.alchemyDetail?.decomposeItems;
        // maximizeChainRatio needs an acyclic tree the walk reaches within its depth cap
        const heights = new Map();
        const heightOf = (hrid, path = new Set()) => {
            if (heights.has(hrid)) return heights.get(hrid);
            if (path.has(hrid)) return Infinity;
            const inner = new Set([...path, hrid]);
            let height = 0;
            for (const output of outputsOf(hrid) ?? []) {
                if (!(Number(output?.count) > 0) || !chainDeps.isChainable(output.itemHrid)) continue;
                height = Math.max(height, 1 + heightOf(output.itemHrid, inner));
            }
            heights.set(hrid, height);
            return height;
        };
        if (heightOf(itemHrid) > CHAIN_MAX_DEPTH) return null;
        const termsCache = new Map();
        const termsOf = (hrid) => {
            if (!termsCache.has(hrid)) {
                const candidates = candidatesFor('decompose', hrid, () =>
                    hrid === itemHrid ? decompose : alchemyProfitCalculator.calculateDecomposeProfit(hrid)
                );
                const terms = [];
                for (const result of candidates) {
                    const stepTerms = decomposeStepTerms(result, outputsOf(hrid), chainDeps);
                    if (stepTerms) terms.push({ ...stepTerms, result });
                }
                termsCache.set(hrid, terms);
            }
            return termsCache.get(hrid);
        };
        return maximizeChainRatio(itemHrid, { termsOf, rootCost });
    }

    /**
     * The tooltip's decompose chain for an item, standalone: what the item tooltip would print for a base
     * copy you hold. Null when the item cannot be decomposed.
     * @param {string} itemHrid
     * @param {Object} [env] - A shared {@link buildSelfUseEnv}; built when omitted
     * @returns {Promise<Object|null>} selfUseDecomposeChain's result plus `topStep`, or null
     */
    async selfUseChainFor(itemHrid, env) {
        try {
            const alchemyProfits = alchemyProfitCalculator.calculateAllProfits(itemHrid, 0);
            const decompose = alchemyProfits?.decompose;
            if (!decompose || !dataManager.getItemDetails(itemHrid)) return null;
            const { chain, topStep } = await this.computeSelfUseChain(
                itemHrid,
                env ?? (await this.buildSelfUseEnv()),
                decompose,
                undefined
            );
            return chain ? { ...chain, topStep } : null;
        } catch (error) {
            console.error('[TooltipPrices] Own-use chain failed for', itemHrid, error);
            return null;
        }
    }

    /**
     * One unit's own-use cost: the cheaper of making it at your bench (the
     * own-use line's make figure, {@link ownUseCompare}) and buying it under
     * your pricing mode.
     * @param {string} itemHrid
     * @param {Object} decompose - The decompose result, whose input price is the buy side
     * @param {Object|null|undefined} craftProfitData - Craft profit already computed, if any
     * @returns {Promise<number|null>}
     */
    async selfUseOwnUseCost(itemHrid, decompose, craftProfitData) {
        return ownUseUnitCost(await this.selfUseCostSources(itemHrid, decompose, craftProfitData));
    }

    /**
     * What one unit costs made and bought, the two {@link selfUseOwnUseCost} takes the cheaper of.
     * @param {string} itemHrid
     * @param {Object} decompose - The decompose result
     * @param {Object|null|undefined} craftProfitData - Craft profit already computed, if any
     * @returns {Promise<{make: number|null, buy: number|null}>}
     */
    async selfUseCostSources(itemHrid, decompose, craftProfitData) {
        let profitData = craftProfitData;
        if (profitData === undefined) {
            profitData = profitCalculator.findProductionAction?.(itemHrid)
                ? await profitCalculator.calculateProfit(itemHrid)
                : null;
        }
        const comparison = profitData
            ? ownUseCompare(profitData, dataManager.getActionDetails?.(profitData.actionHrid) ?? null)
            : null;
        // comparison.buy is null when unpriced, so a 0 there is a custom price saying free
        const decomposeBuy = decompose?.requirementCosts?.[0]?.price;
        const buyCandidates = [comparison?.buy ?? null, decomposeBuy > 0 ? decomposeBuy : null].filter(
            (v) => v !== null
        );
        return {
            make: comparison?.make ?? null,
            buy: buyCandidates.length > 0 ? Math.min(...buyCandidates) : null,
        };
    }

    /**
     * Get ability status for an ability book
     * @param {string} itemHrid - Item HRID (e.g., /items/ice_shield)
     * @returns {Object|null} {learned, level, xp, xpToNext, percentToNext, abilityName,
     *   loadouts, heldBooks, levelWithHeld, freshCost} or null
     */
    getAbilityStatus(itemHrid) {
        const characterData = dataManager.characterData;
        const gameData = dataManager.getInitClientData();

        if (!characterData || !gameData) {
            return null;
        }

        // Convert item HRID to ability HRID (e.g., /items/ice_shield -> /abilities/ice_shield)
        const abilityHrid = itemHrid.replace('/items/', '/abilities/');

        // Get ability details from game data
        const abilityDetails = gameData.abilityDetailMap?.[abilityHrid];

        if (!abilityDetails) {
            return null;
        }

        // Which saved loadouts slot this ability, by name — the answer to "can
        // I coinify these books, or does something still use it"
        const loadouts = [];
        for (const loadout of Object.values(characterData.characterLoadoutMap || {})) {
            if (!loadout?.name) continue;
            if (Object.values(loadout.abilityMap || {}).includes(abilityHrid)) loadouts.push(loadout.name);
        }

        // What reading every held copy would reach, from where the ability is
        const heldBooks = (dataManager.getInventory?.() || [])
            .filter((item) => item?.itemHrid === itemHrid && item?.itemLocationHrid === '/item_locations/inventory')
            .reduce((sum, item) => sum + (Number(item.count) || 0), 0);
        const xpPerBook = Number(gameData.itemDetailMap?.[itemHrid]?.abilityBookDetail?.experienceGain) || 0;

        // Check if player has this ability
        const ability = characterData.characterAbilities?.find((a) => a.abilityHrid === abilityHrid);

        if (!ability) {
            // Not learned. The first held book teaches; the rest level.
            return {
                learned: false,
                abilityName: abilityDetails.name,
                loadouts,
                heldBooks,
                levelWithHeld:
                    heldBooks > 0
                        ? levelAtExperience(gameData.levelExperienceTable, (heldBooks - 1) * xpPerBook)
                        : null,
            };
        }

        // Learned - calculate progress to next level
        const currentLevel = ability.level || 0;
        const currentXp = ability.experience || 0;
        const levelXpTable = gameData.levelExperienceTable;

        if (!levelXpTable) {
            return {
                learned: true,
                level: currentLevel,
                abilityName: abilityDetails.name,
            };
        }

        // Calculate XP to next level
        const nextLevel = currentLevel + 1;
        if (nextLevel > maxLevel(gameData) || !levelXpTable[nextLevel]) {
            // Max level: no progress to show, but the loadouts and the fresh cost still answer
            // "can I coinify these books"
            return {
                learned: true,
                level: currentLevel,
                abilityName: abilityDetails.name,
                maxLevel: true,
                loadouts,
                freshCost: explainAbilityCost(abilityHrid, currentLevel),
            };
        }

        const currentLevelXp = levelXpTable[currentLevel] || 0;
        const nextLevelXp = levelXpTable[nextLevel];
        const xpIntoLevel = currentXp - currentLevelXp;
        const xpToNext = nextLevelXp - currentXp;
        const xpForLevel = nextLevelXp - currentLevelXp;
        const percentToNext = xpIntoLevel / xpForLevel;

        return {
            learned: true,
            level: currentLevel,
            xp: currentXp,
            xpToNext,
            booksToNext: xpPerBook > 0 ? Math.ceil(xpToNext / xpPerBook) : null,
            percentToNext,
            abilityName: abilityDetails.name,
            loadouts,
            heldBooks,
            levelWithHeld:
                heldBooks > 0 && xpPerBook > 0
                    ? levelAtExperience(levelXpTable, currentXp + heldBooks * xpPerBook)
                    : null,
            // What the level already reached would cost to buy today, from
            // nothing — the books to learn and level it, at the book's price
            freshCost: explainAbilityCost(abilityHrid, currentLevel),
        };
    }

    /**
     * Inject ability status display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} abilityStatus - Ability status data
     * @param {boolean} isCollectionTooltip - Whether this is a collection tooltip
     */
    injectAbilityStatusDisplay(tooltipElement, abilityStatus, isCollectionTooltip) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('div[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('div[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        // Check if already injected
        if (tooltipText.querySelector('.mwi-ability-status')) {
            return;
        }

        const statusDiv = document.createElement('div');
        statusDiv.className = 'mwi-ability-status';
        statusDiv.style.cssText = 'margin-top: 8px; border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;';

        let html = '';

        // What reading every held copy would reach, said the same way for a
        // learned book and an unlearned one
        const heldLine =
            abilityStatus.heldBooks > 0 && abilityStatus.levelWithHeld !== null
                ? `<div>Books held: ${numberFormatter(abilityStatus.heldBooks)} \u2192 Lv ${abilityStatus.levelWithHeld}</div>`
                : '';

        if (!abilityStatus.learned) {
            // Not learned
            html += `<div style="color: ${config.COLOR_TOOLTIP_LOSS}; font-weight: 600;">`;
            html += `\u26A0 Unlearned</div>`;
            if (heldLine) {
                html += `<div style="margin-top: 4px; margin-left: 8px; font-size: 0.9em;">${heldLine}</div>`;
            }
        } else {
            // Learned
            html += `<div style="color: ${config.COLOR_TOOLTIP_INFO}; font-weight: 600;">`;
            html += `\u2714 Learned</div>`;

            // Show level and progress
            html += `<div style="margin-top: 4px; margin-left: 8px; font-size: 0.9em;">`;
            html += `<div>Level: ${abilityStatus.level}</div>`;

            if (abilityStatus.maxLevel) {
                html += `<div style="color: ${config.COLOR_TOOLTIP_INFO};">Max Level Reached</div>`;
            } else if (abilityStatus.percentToNext !== undefined) {
                html += `<div>Progress: ${formatPercentage(abilityStatus.percentToNext)}</div>`;
                const books = abilityStatus.booksToNext;
                const booksNote = books > 0 ? ` (${numberFormatter(books)} ${books === 1 ? 'book' : 'books'})` : '';
                html += `<div style="opacity: 0.7;">XP to Next: ${numberFormatter(abilityStatus.xpToNext)}${booksNote}</div>`;
            }

            html += heldLine;

            // What the level already reached would cost to buy today \u2014 the
            // sunk value a "should I coinify these" decision weighs
            const fresh = abilityStatus.freshCost;
            if (fresh?.total > 0) {
                html +=
                    `<div style="opacity: 0.7;">Fresh to Lv ${abilityStatus.level}: ` +
                    `${fresh.estimated ? '~' : ''}${formatTooltipPrice(Math.round(fresh.total))} (${numberFormatter(Math.ceil(fresh.books))} books)</div>`;
            }

            html += '</div>';
        }

        // Named rather than counted: "in 2 loadouts" still makes you open the
        // loadouts tab to find out which two
        if (abilityStatus.loadouts?.length) {
            html +=
                `<div style="margin-top: 4px; color: ${config.COLOR_TOOLTIP_INFO}; font-size: 0.9em;">` +
                `In loadouts: ${abilityStatus.loadouts.join(', ')}</div>`;
        }

        // Nothing worth a bordered section (e.g. a maxed ability hovered with no
        // held books and no loadouts) — leave the tooltip untouched.
        if (!html) {
            return;
        }

        statusDiv.innerHTML = html;
        tooltipText.appendChild(statusDiv);
    }

    /**
     * Which saved loadouts a hovered item stack is slotted in.
     *
     * Reads `characterData.characterLoadoutMap` directly — the same field
     * `getAbilityStatus` above reads for ability books — rather than the
     * separate `loadout-snapshot.js` cache, which only fills in behind its own
     * feature switch. This is available whenever a character is loaded.
     * `highestOwnedEnhancements`/`resolveEnhancementLevel` are the same pure
     * helpers `loadout-snapshot.js` resolves equipment through everywhere else
     * (lifted to `utils/loadout-equipment.js` so this market-bundle module can
     * use them without importing that combat-bundle module's snapshot store).
     *
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - The hovered stack's enhancement level
     * @returns {{hasLoadouts: boolean, loadouts: string[]}|null} Null with no
     *   character data loaded yet at all
     */
    getLoadoutMarks(itemHrid, enhancementLevel) {
        const characterData = dataManager.characterData;
        if (!characterData) return null;
        // Freshly read on every hover, not cached: the same pattern
        // `resolveEquipment` in loadout-snapshot.js uses, so a copy just
        // enhanced past a loadout's stale wearableMap level is reflected the
        // next time this item is hovered, not until some invalidation fires.
        const owned = highestOwnedEnhancements();
        const loadoutMap = characterData.characterLoadoutMap;
        const trial = this.getTrialLoadouts(itemHrid, enhancementLevel, owned);
        const skip = new Set(trial.map((entry) => entry.id));
        const marks = config.getSetting('itemTooltip_loadoutMarks')
            ? loadoutsContainingItem(loadoutMap, itemHrid, enhancementLevel, owned, skip)
            : null;
        return { hasLoadouts: false, loadouts: [], ...marks, showList: Boolean(marks), trial };
    }

    /**
     * The loadouts this character is signed up with for this week's trials that slot an item stack.
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - The hovered stack's enhancement level
     * @param {Map<string, number>} owned - From `highestOwnedEnhancements`
     * @returns {Array<{id: string, name: string, kinds: string[]}>} Empty without TrialMaxxing
     */
    getTrialLoadouts(itemHrid, enhancementLevel, owned) {
        if (!trialLineWanted()) return [];
        const characterId = dataManager.getCurrentCharacterId?.();
        const tracker = guildXpTracker();
        const signup = trialSignup(tracker?.getMemberMeta?.(String(characterId)), tracker?.getCurrentWeekStartAt?.());
        if (!signup) return [];

        const found = new Map();
        for (const kind of ['combat', 'skilling']) {
            const id = String(signup[`${kind}LoadoutId`]);
            const loadout = dataManager.characterData?.characterLoadoutMap?.[id];
            if (!loadout?.name || !loadoutSlotsItem(loadout, itemHrid, enhancementLevel, owned)) continue;
            if (!found.has(id)) found.set(id, { id, name: loadout.name, kinds: [] });
            found.get(id).kinds.push(kind);
        }
        return [...found.values()];
    }

    /**
     * Inject the "In loadouts" section into an item tooltip.
     *
     * Three readings, never collapsed into each other: named loadouts when the
     * item matches any, "not in any saved loadout" when the character has
     * loadouts but none slot this item/level, and "no loadouts saved" when the
     * character has not saved any loadout at all — that last one must never
     * read as the second, or a player who has simply never opened the
     * Loadouts tab would be told their gear is not equipped anywhere, which is
     * not something this can know.
     *
     * @param {Element} tooltipElement - Tooltip element
     * @param {{hasLoadouts: boolean, loadouts: string[]}} marks - From `getLoadoutMarks`
     * @param {boolean} isCollectionTooltip - Whether this is a collection tooltip
     */
    injectLoadoutMarksDisplay(tooltipElement, marks, isCollectionTooltip) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('div[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('div[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText || tooltipText.querySelector('.mwi-loadout-marks')) {
            return;
        }

        const div = document.createElement('div');
        div.className = 'mwi-loadout-marks';
        div.style.cssText = 'margin-top: 8px; font-size: 0.9em;';

        // Named rather than counted: "in 2 loadouts" still makes you open the
        // loadouts tab to find out which two (same reasoning as ability status).
        // With the item's only loadouts named on the trial line, there is nothing left for this one
        if (!marks.showList || (marks.trial?.length && !marks.loadouts.length)) {
            div.innerHTML = '';
        } else if (marks.loadouts.length) {
            div.innerHTML = `<div style="color: ${config.COLOR_TOOLTIP_INFO};">In loadouts: ${marks.loadouts.join(', ')}</div>`;
        } else if (marks.hasLoadouts) {
            div.innerHTML = `<div style="color: ${config.COLOR_TEXT_SECONDARY};">Not in any saved loadout</div>`;
        } else {
            div.innerHTML = `<div style="color: ${config.COLOR_TEXT_SECONDARY};">No loadouts saved</div>`;
        }

        if (marks.trial?.length) {
            const line = document.createElement('div');
            line.className = 'mwi-trial-loadout';
            line.style.color = config.COLOR_TOOLTIP_INFO;
            const names = marks.trial.map((entry) => `${entry.name} (${entry.kinds.join(', ')})`);
            line.textContent = `In your trial loadout this week: ${names.join(', ')}`;
            div.appendChild(line);
        }
        if (!div.childNodes.length) return;

        tooltipText.appendChild(div);
    }

    /**
     * Add the ability-status block to a tooltip shown for an ability itself
     * (in a loadout or ability slot), not its book item. Reuses the book
     * tooltip's computation; dedups per ability on the popper.
     * @param {HTMLElement} tooltipElement - The MuiTooltip popper
     * @param {string} abilityHrid - e.g. '/abilities/precision'
     */
    /**
     * Map an ability's display name (as the tooltip prints it) back to its hrid.
     * @param {string} name - e.g. 'Berserk'
     * @returns {string|null} e.g. '/abilities/berserk', or null if unknown
     */
    abilityHridFromName(name) {
        if (!name) return null;
        const map = dataManager.getInitClientData()?.abilityDetailMap;
        if (!map) return null;
        const wanted = name.toLowerCase();
        for (const [hrid, detail] of Object.entries(map)) {
            if ((detail?.name || '').toLowerCase() === wanted) return hrid;
        }
        return null;
    }

    /**
     * The level an ability tooltip is showing, from its "Level: N" line. On
     * another player's profile this is that player's level.
     * @param {HTMLElement} abilityTooltip
     * @returns {number} the level, or 0 if not found
     */
    _abilityTooltipLevel(abilityTooltip) {
        const digits = gameDigitsSource({ decimal: false });
        const match = (abilityTooltip.textContent || '').match(new RegExp(`Level:\\s*(${digits})`));
        return match ? Math.trunc(parseGameNumber(match[1], 0)) : 0;
    }

    /**
     * Append a "Fresh to Lv N" line to an ability's own tooltip, priced at the
     * level the tooltip shows (so it is correct on other players' profiles).
     * @param {HTMLElement} tooltipElement - The MuiTooltip popper
     * @param {HTMLElement} abilityTooltip - The ability-tooltip content node
     * @param {string} abilityHrid - e.g. '/abilities/berserk'
     */
    injectAbilityFreshCost(tooltipElement, abilityTooltip, abilityHrid) {
        if (tooltipElement.dataset.abilityFreshProcessed === abilityHrid) {
            return;
        }
        tooltipElement.dataset.abilityFreshProcessed = abilityHrid;

        const level = this._abilityTooltipLevel(abilityTooltip);
        if (!level || level < 1) return;

        const fresh = explainAbilityCost(abilityHrid, level);
        if (!fresh || !(fresh.total > 0)) return;

        const container = tooltipElement.querySelector('.MuiTooltip-tooltip') || tooltipElement;
        if (container.querySelector('.mwi-ability-fresh')) return;

        const div = document.createElement('div');
        div.className = 'mwi-ability-fresh';
        div.style.cssText =
            'margin-top: 8px; border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px; opacity: 0.85;';
        div.textContent =
            `Fresh to Lv ${level}: ${fresh.estimated ? '~' : ''}${formatTooltipPrice(Math.round(fresh.total))} ` +
            `(${numberFormatter(Math.ceil(fresh.books))} books)`;
        container.appendChild(div);
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            uninstallEnhancementSourceToggle();
            uninstallKeepToggle();
            uninstallVolumeCapKey();
            this.unwatchKeepChipSetting?.();
            this.unwatchKeepChipSetting = null;
            this.unwatchMarkMeaning?.();
            this.unwatchMarkMeaning = null;
            selfUseWanted.stopWatching();
            stopInsteadListeners();
            clearCraftSellCache();

            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Tooltip Prices] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const tooltipPrices = new TooltipPrices();

export default tooltipPrices;
