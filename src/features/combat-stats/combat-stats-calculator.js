/**
 * Combat Statistics Calculator
 * Calculates income, profit, consumable costs, and other statistics
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { DUNGEON_CHEST_ENTRY_KEYS, DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { describeKeyCost, resolveKeyPricing } from '../../utils/key-cost.js';
import { treasureTracker } from '../../utils/bundle-bridge.js';
import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { ironCowBook, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { describeChestValue } from '../../utils/chest-value-minimum.js';
import { salesTaxNetted } from './sales-tax-view.js';
import { dungeonLootDuration } from './dungeon-loot-clock.js';

/**
 * Below this many openings a treasure reading is luck, not a rate.
 *
 * The adjustment exists to capture persistent effects — a level gap, a build —
 * and at a few hundred openings the sampling noise on the return falls under
 * the size of the effects worth adjusting for.
 */
export const MIN_OPENED_FOR_PROFIT_ADJUST = 300;

/**
 * How the player's own measured treasure rate should scale one dungeon chest's EV.
 *
 * The measurement is the treasure tracker's ledger — what actually came out of
 * this chest kind across every recorded opening, against the drop table's
 * expectation, both at today's prices. Only when the `dropLuck_profitAdjust`
 * setting is on, only for the regular dungeon chests a completion pays (never
 * other openables), and only when at least {@link MIN_OPENED_FOR_PROFIT_ADJUST}
 * openings back the reading — otherwise null, and the estimate stays at the
 * drop-table expectation.
 *
 * The tracker is reached through the global rather than imported: it lives in
 * the market bundle, this calculator is carried by others, and a second copy
 * of the tracker would be a second, empty ledger.
 *
 * @param {string} itemHrid - The loot item
 * @returns {{ratio: number, chests: number}|null} Null when no adjustment applies
 */
function chestLuckAdjustment(itemHrid) {
    if (!DUNGEON_CHEST_ENTRY_KEYS[itemHrid]) return null;
    if (!config.getSetting('dropLuck_profitAdjust')) return null;

    const measured = treasureTracker()?.measuredReturn?.(itemHrid);
    if (!measured || !(measured.opened >= MIN_OPENED_FOR_PROFIT_ADJUST)) return null;
    return { ratio: measured.ratio, chests: measured.opened };
}

/**
 * The adjustment in words, for wherever an adjusted figure is shown.
 *
 * The adjustment must never be silent: a profit estimate scaled by a personal
 * measurement has to say so, or it reads as the drop-table expectation it no
 * longer is.
 *
 * @param {{itemName: string, ratio: number, chests: number}} adjustment - One
 *   entry from `chestLuckAdjustments`
 * @returns {string} e.g. "Chimerical Chest EV adjusted by your measured -7.4% return (5,490 opened)"
 */
export function describeLuckAdjustment(adjustment) {
    const percent = (adjustment.ratio - 1) * 100;
    const signed = `${percent >= 0 ? '+' : ''}${percent.toFixed(1)}%`;
    const chests = Math.round(adjustment.chests).toLocaleString('en-US');
    return `${adjustment.itemName} EV adjusted by your measured ${signed} return (${chests} opened)`;
}

/**
 * What one container in the loot is worth before any luck adjustment, as the Combat Sim, the loot log and the Dungeon
 * ROI board value it: a content priced only from the game's value map is left out, and the figure is a minimum.
 * @param {string} itemHrid - Container
 * @returns {{value: number, minimum: boolean}|null} Null when nothing in it is priced
 */
function containerValue(itemHrid) {
    const ev =
        expectedValueCalculator.getCachedValue(itemHrid) || expectedValueCalculator.calculateSingleContainer(itemHrid);
    if (!(ev > 0)) return null;
    const counts = expectedValueCalculator.getContainerCounts?.(itemHrid);
    return describeChestValue(
        { expectedValue: ev, estimatedCount: counts?.estimatedCount, isPartial: counts?.missingCount > 0 },
        () => expectedValueCalculator.calculateFirmContainerValue(itemHrid)
    );
}

/**
 * What one loot entry is worth, both sides of the book — plus `value`, what it
 * is worth at the Buy/Sell pricing the player has actually configured.
 *
 * The one place this pricing rule is written. `calculateIncome` sums it and
 * `calculateIncomeItems` lists it per item, so the total shown on a card and
 * the rows an expanded breakdown adds up can never disagree about what a
 * single drop was worth — they read the same number.
 *
 * `ask`/`bid` stay the raw book sides (Combat Revenue's Lazy/Mid/Patient
 * scenario picker and the Combat Statistics popup's own Ask/Bid toggle read
 * these directly, and must keep seeing the true book, not a reading of the
 * global Buy/Sell setting). `value` is the new, third figure: the same
 * pricing everywhere else profit is priced — `getItemPriceInfo`'s `'sell'` side,
 * which follows `profitCalc_pricingMode` and the per-side patient tick — so
 * Party Loot's banked figure moves when that setting does, the way the combat
 * sim's drop values already do. A price only the game's value map supplies is
 * no price here, as in the sim: one lone order on a thin book sets that map.
 *
 * @param {Object} loot - One entry from a lootMap (`{itemHrid, count}`)
 * @returns {{ask: number, bid: number, value: number}}
 */
export function valueOfLoot(loot) {
    const itemCount = loot.count;

    // Coins are revenue at face value (1 coin = 1 gold), on every reading
    if (loot.itemHrid === '/items/coin') {
        return { ask: itemCount, bid: itemCount, value: itemCount };
    }

    const itemDetails = dataManager.getItemDetails(loot.itemHrid);
    if (itemDetails?.isOpenable) {
        // Openable containers (chests, crates, etc.): use expected value —
        // side-independent, so `value` reads the same as `ask`/`bid`
        const ev = containerValue(loot.itemHrid)?.value ?? 0;
        if (!(ev > 0)) return { ask: 0, bid: 0, value: 0 };

        // A dungeon chest may be worth what *this player* measures it at
        // rather than what the table promises — see `chestLuckAdjustment`;
        // null means no adjustment
        const adjustment = chestLuckAdjustment(loot.itemHrid);
        const adjustedEv = adjustment ? ev * adjustment.ratio : ev;
        const total = adjustedEv * itemCount;
        return { ask: total, bid: total, value: total };
    }

    // Other items: market price, or an Iron Cow character's own valuation
    const ironCow = ironCowBook(loot.itemHrid);
    const prices = ironCow ?? marketAPI.getPrice(loot.itemHrid);

    // Drops are sold on the market, so the sale tax comes off what they fetch
    // when the reader has asked for net income. Coin is handled above (face
    // value, never sold); containers use an expected value that is already
    // net of the tax. A vendor or coinify value is not a market sale and is
    // untaxed — and neither is a plain market price on an Iron Cow character,
    // which has no market access to realize it through either.
    const taxRate =
        !ironCow && !isIronCowCharacter() && salesTaxNetted()
            ? loot.itemHrid === COWBELL_BAG_HRID
                ? COWBELL_BAG_TAX
                : MARKET_TAX
            : 0;
    // One unit's price is taxed as the game pays it, qty * floor(price * 0.96), not the rate on the stack
    const stackValue = (price) => (taxRate > 0 ? itemCount * floorPriceAfterTax(price, taxRate) : price * itemCount);

    // The configured sell side — `getItemPriceInfo` already folds in custom price
    // overrides, the Iron Cow valuation and the patient tick, so this is
    // exactly what every other profit figure in the script reads
    const configured = getItemPriceInfo(loot.itemHrid, { context: 'profit', side: 'sell' });
    const configuredPrice = configured?.estimated ? null : configured?.price;
    const value = typeof configuredPrice === 'number' && configuredPrice >= 0 ? stackValue(configuredPrice) : 0;

    // Resolved apart from the raw book: an override can price a drop the
    // marketplace snapshot has no entry for
    if (!prices) return { ask: 0, bid: 0, value };
    // A side held at the usual price (the game's ranges are off) is no order on the book: left out and flagged as
    // unpriced, as `value` leaves an estimate out
    return {
        ask: prices.askEstimated ? 0 : stackValue(prices.ask),
        bid: prices.bidEstimated ? 0 : stackValue(prices.bid),
        value,
    };
}

/**
 * Calculate total income from loot
 * @param {Object} lootMap - totalLootMap from player data
 * @returns {Object} { ask: number, bid: number, value: number }
 */
export function calculateIncome(lootMap) {
    let totalAsk = 0;
    let totalBid = 0;
    let totalValue = 0;

    if (!lootMap) {
        return { ask: 0, bid: 0, value: 0 };
    }

    for (const loot of Object.values(lootMap)) {
        const value = valueOfLoot(loot);
        totalAsk += value.ask;
        totalBid += value.bid;
        totalValue += value.value;
    }

    return { ask: totalAsk, bid: totalBid, value: totalValue };
}

/**
 * Every loot entry, what it was and what it is worth, for a full income
 * breakdown display.
 *
 * Each entry's value comes from `valueOfLoot` — the same rule
 * `calculateIncome` sums — so this list always totals to `calculateIncome`'s
 * figures exactly; nothing here invents a second pricing mode for display.
 * Sorted by bid value descending, so the biggest contributor to a run's
 * income reads first.
 *
 * @param {Object} lootMap - totalLootMap from player data
 * @returns {Array<Object>} `{itemHrid, itemName, count, isOpenable,
 *   unitValue: {ask, bid, value}, totalValue: {ask, bid, value}, unpriced: {ask, bid, value}}`, where `unpriced` says a
 *   side of the total leaves some or all of this drop out for want of a price
 */
export function calculateIncomeItems(lootMap) {
    if (!lootMap) return [];

    const items = [];
    for (const loot of Object.values(lootMap)) {
        const itemDetails = dataManager.getItemDetails(loot.itemHrid);
        const totalValue = valueOfLoot(loot);
        const count = loot.count || 0;
        const isDrop = count > 0 && loot.itemHrid !== '/items/coin';
        // A chest can have a positive value and still leave unpriced or guessed contents out of it
        const partial = isDrop && itemDetails?.isOpenable && containerValue(loot.itemHrid)?.minimum === true;

        items.push({
            itemHrid: loot.itemHrid,
            itemName: itemDetails?.name || (loot.itemHrid === '/items/coin' ? 'Coin' : loot.itemHrid),
            count,
            isOpenable: Boolean(itemDetails?.isOpenable),
            unitValue:
                count > 0
                    ? { ask: totalValue.ask / count, bid: totalValue.bid / count, value: totalValue.value / count }
                    : { ask: 0, bid: 0, value: 0 },
            totalValue,
            unpriced: {
                ask: Boolean(isDrop && (partial || !(totalValue.ask > 0))),
                bid: Boolean(isDrop && (partial || !(totalValue.bid > 0))),
                value: Boolean(isDrop && (partial || !(totalValue.value > 0))),
            },
        });
    }

    // Sorted by the figure Party Loot actually shows, so the biggest
    // contributor to the card's own total reads first under any pricing setting
    items.sort((a, b) => b.totalValue.value - a.totalValue.value || a.itemName.localeCompare(b.itemName));
    return items;
}

/**
 * Build per-chest income breakdown for expandable Income display
 * Only marks isDungeonRun when regular dungeon chests are present
 * @param {Object} lootMap - totalLootMap from player data
 * @returns {Object} { isDungeonRun: boolean, breakdown: Array }
 */
export function calculateIncomeBreakdown(lootMap) {
    if (!lootMap) {
        return { isDungeonRun: false, breakdown: [] };
    }

    let isDungeonRun = false;
    const breakdown = [];

    for (const loot of Object.values(lootMap)) {
        const itemDetails = dataManager.getItemDetails(loot.itemHrid);
        if (!itemDetails?.isOpenable) {
            continue;
        }

        if (DUNGEON_CHEST_ENTRY_KEYS[loot.itemHrid]) {
            isDungeonRun = true;
        }

        const evData = expectedValueCalculator.isInitialized
            ? expectedValueCalculator.calculateExpectedValue(loot.itemHrid)
            : null;
        // The rule `valueOfLoot` applies, so this row and the income above it are one figure
        const described = describeChestValue(evData, () =>
            expectedValueCalculator.calculateFirmContainerValue(loot.itemHrid)
        );
        const baseEv = described?.value ?? 0;
        // Carried on the row rather than applied silently, so the display can
        // mark the figure and say what moved it
        const luckAdjustment = baseEv > 0 ? chestLuckAdjustment(loot.itemHrid) : null;
        const evPerChest = luckAdjustment ? baseEv * luckAdjustment.ratio : baseEv;
        const totalValue = evPerChest * loot.count;

        breakdown.push({
            itemHrid: loot.itemHrid,
            itemName: itemDetails.name,
            count: loot.count,
            evPerChest,
            totalValue,
            luckAdjustment,
            // Some content has no price, or only a guess from the game's value map: left out of the figures
            minimum: Boolean(described?.minimum),
            drops: evData?.drops ?? [],
        });
    }

    return { isDungeonRun, breakdown };
}

/**
 * Calculate entry and chest key costs from dungeon chests dropped
 *
 * Each regular dungeon chest in the loot map represents one entry key consumed,
 * and every chest (regular or refinement) represents one chest key.
 *
 * A key is costed per the key pricing setting — see `describeKeyCost` in
 * `src/utils/key-cost.js`: a market mode (ask/bid/synced) always charges the
 * market price, the craft mode always charges the recipe, and either falls
 * back to the other route only when its own side cannot be priced at all.
 * The alternative and the crafting time ride along in the breakdown so the
 * display can show it. A key that is neither on the market nor craftable has no
 * row and is named in `unpriced`: the total, and the profit built on it, leaves
 * its cost out, which a display has to say.
 *
 * @param {Object} lootMap - totalLootMap from player data
 * @param {number} durationSeconds - Combat duration in seconds (for daily rate)
 * @param {Object} [options]
 * @param {'ask'|'bid'} [options.side] - Cost the keys (or their materials) at this side instead of the key
 *   setting's; the setting still decides between buying and crafting
 * @returns {Object} { ask, bid, dailyCost, breakdown, pricingMode, estimated, unpriced: string[] }
 */
export function calculateKeyCosts(lootMap, durationSeconds, { side } = {}) {
    let totalCost = 0;
    const breakdown = [];
    // Resolved once for the whole run: `priceSide` is the market side (ask/bid)
    // and `basis` says whether a `craft` setting should override the
    // cheaper-of-the-two comparison. Passing `priceSide` alone as `describeKeyCost`'s
    // `mode` would force the market basis (see that function's `options.mode ?
    // 'market' : resolved.basis` fallback) and silently ignore a `craft` setting.
    const { priceSide: settingSide, basis: keyPricingBasis } = resolveKeyPricing();
    const keyPricingSetting = side || settingSide;

    if (!lootMap) {
        return {
            ask: 0,
            bid: 0,
            dailyCost: 0,
            breakdown: [],
            pricingMode: keyPricingSetting,
            estimated: false,
            unpriced: [],
        };
    }

    // Shared across every key in the run: dungeon key recipes lean on the same
    // materials, and costing them one key at a time re-derives the same tree.
    const memo = new Map();
    const actionStats = new Map();
    const costOf = (keyHrid) =>
        describeKeyCost(keyHrid, { mode: keyPricingSetting, basis: keyPricingBasis, memo, actionStats });

    const unpriced = new Set();
    const addRow = (keyHrid, count) => {
        const keyCost = costOf(keyHrid);
        if (keyCost.unitCost === null) {
            if (count > 0) unpriced.add(keyHrid);
            return;
        }

        const itemCost = keyCost.unitCost * count;
        totalCost += itemCost;

        // Not rounded up: the popup's daily rows multiply this by the price and sit beside `dailyCost`, which is
        // exact, so a ceiling here made the rows add up to more than the total shown under them
        const consumedPerDay = durationSeconds > 0 ? (count / durationSeconds) * 86400 : 0;

        breakdown.push({
            itemHrid: keyHrid,
            itemName: keyCost.itemName,
            count,
            consumedPerDay,
            pricePerItem: keyCost.unitCost,
            totalCost: itemCost,
            keyCost,
        });
    };

    for (const loot of Object.values(lootMap)) {
        const keyHrid = DUNGEON_CHEST_ENTRY_KEYS[loot.itemHrid];
        if (!keyHrid) continue;
        addRow(keyHrid, loot.count);
    }

    // Second pass: aggregate chest key costs (regular + refinement chests share the same key)
    const chestKeyCounts = {};
    for (const loot of Object.values(lootMap)) {
        const keyHrid = DUNGEON_CHEST_CHEST_KEYS[loot.itemHrid];
        if (!keyHrid) continue;
        chestKeyCounts[keyHrid] = (chestKeyCounts[keyHrid] || 0) + loot.count;
    }

    for (const [keyHrid, count] of Object.entries(chestKeyCounts)) {
        addRow(keyHrid, count);
    }

    const finalDailyCost = durationSeconds > 0 ? calculateDailyRate(totalCost, durationSeconds) : 0;

    return {
        ask: totalCost,
        bid: totalCost,
        dailyCost: finalDailyCost,
        breakdown,
        pricingMode: keyPricingSetting,
        // A key in the total is costed from crafting materials priced from the game's value map: an estimate
        estimated: breakdown.some((row) => row.keyCost?.estimated === true),
        unpriced: [...unpriced],
    };
}

/**
 * Calculate consumable costs based on actual consumption with baseline estimates
 * Uses weighted average: 90% actual data + 10% baseline estimate (like MCS)
 *
 * `pricePerItem`/`totalCost` stay the raw ask (the Combat Profit panel's ask-cost
 * cases and the Combat Statistics popup's own Ask/Bid toggle read these).
 * `priceBid` is the raw bid, or the ask where there is none (`bidFromAsk`), for
 * the panel's bid-cost cases. `priceValue`/`totalCostValue` are the new,
 * third figure: consumables are a purchase, so they are costed at the
 * configured *buy* side (`getItemPrice`'s `'buy'`) — the same setting Party
 * Loot's loot income now follows on the sell side.
 *
 * @param {Array} consumables - combatConsumables array from player data (with consumed field)
 * @param {number} durationSeconds - Combat duration in seconds
 * @returns {Object} { total: number, totalValue: number, breakdown: Array }
 */
export function calculateConsumableCosts(consumables, durationSeconds) {
    if (!consumables || consumables.length === 0 || !durationSeconds || durationSeconds <= 0) {
        return { total: 0, totalValue: 0, breakdown: [] };
    }

    let totalCost = 0;
    let totalCostValue = 0;
    const breakdown = [];

    for (const consumable of consumables) {
        const consumed = consumable.consumed || 0;
        const actualConsumed = consumable.actualConsumed || 0;
        const _elapsedSeconds = consumable.elapsedSeconds || 0;

        // Skip if no consumption (even estimated)
        if (consumed <= 0) {
            continue;
        }

        // No market entry at all is not the same as an ask of 0 — the former is
        // "nobody has ever listed this," the latter is a real, if worthless,
        // price. Billing the unpriced case at a fabricated 500 coins/unit
        // silently corrupted the run's cost total and the forecast's per-item
        // cost with a number nothing backs; null lets both correctly report
        // the item as unpriced instead.
        const prices = ironCowBook(consumable.itemHrid) ?? marketAPI.getPrice(consumable.itemHrid);
        // A side held at the usual price is no order to buy from, so it is unpriced too
        const itemPrice = Number(prices?.ask) > 0 && !prices.askEstimated ? Number(prices.ask) : null;
        const itemCost = itemPrice === null ? 0 : itemPrice * consumed;

        totalCost += itemCost;

        // The bid cases of the Combat Profit panel buy by order. No bid on the book: the ask stands in, marked
        const bidPrice = Number(prices?.bid) > 0 && !prices.bidEstimated ? Number(prices.bid) : null;

        // Same null-means-unpriced rule as above, at whichever side the Buy
        // setting resolves to (Instant/Patient/Patient +1)
        const configured = getItemPriceInfo(consumable.itemHrid, { context: 'profit', side: 'buy' });
        const priceValue = typeof configured?.price === 'number' && configured.price > 0 ? configured.price : null;
        // A price filled in from the official value map is a stand-in for a listing, so the figures built on it
        // (the cost, the refill bill) are estimates; a custom or Iron Cow figure is not
        const priceEstimated = priceValue !== null && Boolean(configured?.estimated);
        const itemCostValue = priceValue === null ? 0 : priceValue * consumed;

        totalCostValue += itemCostValue;

        // Get item name from data manager
        const itemDetails = dataManager.getItemDetails(consumable.itemHrid);
        const itemName = itemDetails?.name || consumable.itemHrid;

        breakdown.push({
            itemHrid: consumable.itemHrid,
            itemName: itemName,
            count: consumed,
            consumedPerDay: consumable.consumedPerDay || 0,
            pricePerItem: itemPrice,
            totalCost: itemCost,
            priceBid: bidPrice ?? itemPrice,
            bidFromAsk: bidPrice === null && itemPrice !== null,
            priceValue,
            priceEstimated,
            totalCostValue: itemCostValue,
            startingCount: consumable.startingCount,
            currentCount: consumable.currentCount,
            actualConsumed: actualConsumed,
            defaultConsumed: consumable.defaultConsumed || 0,
            consumptionRate: consumable.consumptionRate,
            elapsedSeconds: consumable.elapsedSeconds || 0,
            inventoryAmount: consumable.inventoryAmount || consumable.currentCount,
            timeToZeroSeconds: consumable.timeToZeroSeconds || Infinity,
        });
    }

    return { total: totalCost, totalValue: totalCostValue, breakdown };
}

/**
 * Calculate total experience
 * @param {Object} experienceMap - totalSkillExperienceMap from player data
 * @returns {number} Total experience
 */
export function calculateTotalExperience(experienceMap) {
    if (!experienceMap) {
        return 0;
    }

    let total = 0;
    for (const exp of Object.values(experienceMap)) {
        total += exp;
    }

    return total;
}

/**
 * Calculate daily rate
 * @param {number} total - Total value
 * @param {number} durationSeconds - Duration in seconds
 * @returns {number} Value per day
 */
export function calculateDailyRate(total, durationSeconds) {
    if (durationSeconds <= 0) {
        return 0;
    }

    const durationDays = durationSeconds / 86400; // 86400 seconds in a day
    return total / durationDays;
}

/**
 * Format loot items for display, most valuable first.
 *
 * `totalValue` is each drop at the player's configured Sell side (the profit pricing mode, patient tick,
 * custom price, Iron Cow value, and a dungeon chest's measured luck), the same figure `valueOfLoot().value`
 * and a Party Loot card use, so the drop order of the popup, the chat line's top drop and Party Loot agree.
 * The popup's own Ask/Bid income and consumable figures are separate and untouched.
 * @param {Object} lootMap - totalLootMap from player data
 * @returns {Array} Array of { count, itemHrid, itemName, rarity, totalValue }
 */
export function formatLootList(lootMap) {
    if (!lootMap) {
        return [];
    }

    const items = [];

    for (const loot of Object.values(lootMap)) {
        const itemDetails = dataManager.getItemDetails(loot.itemHrid);

        const totalValue = valueOfLoot(loot).value;

        items.push({
            count: loot.count,
            itemHrid: loot.itemHrid,
            itemName: itemDetails?.name || 'Unknown',
            rarity: itemDetails?.rarity || 0,
            totalValue,
        });
    }

    // Sort by total value descending, then by name for ties
    items.sort((a, b) => {
        if (b.totalValue !== a.totalValue) {
            return b.totalValue - a.totalValue;
        }
        return a.itemName.localeCompare(b.itemName);
    });

    return items;
}

/**
 * Calculate all statistics for a player
 * @param {Object} playerData - Player data from combat data
 * @param {number|null} durationSeconds - Combat duration in seconds (from DOM or null)
 * @returns {Object} Calculated statistics
 */
export function calculatePlayerStats(playerData, durationSeconds = null) {
    // Every drop and coin, with a unit and total value at both prices — the
    // itemized form of `income` below, for a per-character breakdown display
    const incomeItems = calculateIncomeItems(playerData.loot);

    // Income is the itemized rows summed rather than a second call to
    // `calculateIncome` over the same lootMap: both walk the same entries
    // through the same `valueOfLoot`, so summing here is exactly `calculateIncome`'s
    // total and a card's headline figure can never drift from what its own
    // breakdown rows add up to.
    const income = incomeItems.reduce(
        (sum, item) => ({
            ask: sum.ask + item.totalValue.ask,
            bid: sum.bid + item.totalValue.bid,
            value: sum.value + item.totalValue.value,
        }),
        { ask: 0, bid: 0, value: 0 }
    );
    const incomeBreakdownData = calculateIncomeBreakdown(playerData.loot);

    // Every chest whose EV was scaled by the player's measured luck, so each
    // display of income or profit can label the adjustment
    const chestLuckAdjustments = incomeBreakdownData.breakdown
        .filter((row) => row.luckAdjustment)
        .map((row) => ({ itemName: row.itemName, ...row.luckAdjustment }));

    // Use provided duration or default to 0 (will show 0 for rates if no duration)
    const duration = durationSeconds || 0;

    // Dungeon loot and keys are rated over the time the chests cover, leaving out the run in progress.
    // Food, drink and experience keep the full elapsed time
    const lootDuration = incomeBreakdownData.isDungeonRun ? dungeonLootDuration(playerData, duration) : duration;

    // Calculate daily income
    const dailyIncomeAsk = lootDuration > 0 ? calculateDailyRate(income.ask, lootDuration) : 0;
    const dailyIncomeBid = lootDuration > 0 ? calculateDailyRate(income.bid, lootDuration) : 0;
    const dailyIncomeValue = lootDuration > 0 ? calculateDailyRate(income.value, lootDuration) : 0;

    // Calculate consumable costs based on ACTUAL consumption.
    //
    // Returned as `{ask, bid, value}`, because every banked figure (Party Loot,
    // the Total Profit tile) reads a side off it. As a bare number `.bid` was
    // undefined and those figures charged a run nothing for its food and
    // drink. `ask` and `bid` carry the one raw-ask figure (the Ask/Bid popup
    // toggle prices a purchase at the ask whichever side it reads income at);
    // `value` is the configured Buy-side figure Party Loot reads instead. The
    // panel's bid-cost cases read the `...Bid` fields below.
    const consumableData = calculateConsumableCosts(playerData.consumables, duration);
    const consumableCosts = { ask: consumableData.total, bid: consumableData.total, value: consumableData.totalValue };
    const consumableBreakdown = consumableData.breakdown;

    // Calculate daily consumable costs using pre-calculated per-day rates (MCS-style)
    // An unpriced item's pricePerItem is null now rather than a fabricated
    // number (see calculateConsumableCosts) — treated as costing nothing here
    // rather than turning the whole daily total into NaN
    const dailyConsumableCosts = consumableBreakdown.reduce(
        (sum, item) => sum + (item.consumedPerDay || 0) * item.pricePerItem,
        0
    );
    // The same daily rate, at the configured Buy side rather than the raw ask
    const dailyConsumableCostsValue = consumableBreakdown.reduce(
        (sum, item) => sum + (item.consumedPerDay || 0) * item.priceValue,
        0
    );

    // Calculate entry key costs (1:1 with regular dungeon chests dropped)
    const keyData = calculateKeyCosts(playerData.loot, lootDuration);
    // Keys already follow their own `profitCalc_keyPricingMode` setting rather
    // than the Buy/Sell one — `ask` and `bid` are already the one costed
    // figure (see `calculateKeyCosts`), and `value` is the same number so a
    // generic reader of `.value` does not have to special-case keys
    const keyCosts = { ask: keyData.ask, bid: keyData.bid, value: keyData.ask, estimated: keyData.estimated === true };
    const dailyKeyCosts = keyData.dailyCost;
    const keyBreakdown = keyData.breakdown;
    const keyPricingMode = keyData.pricingMode;

    // Calculate daily profit (income minus consumables and key costs)
    const dailyProfitAsk = dailyIncomeAsk - dailyConsumableCosts - dailyKeyCosts;
    const dailyProfitBid = dailyIncomeBid - dailyConsumableCosts - dailyKeyCosts;
    const dailyProfitValue = dailyIncomeValue - dailyConsumableCostsValue - dailyKeyCosts;

    // The same costs bought by order, for the panel's "(Bid)" cost cases
    const dailyConsumableCostsBid = consumableBreakdown.reduce(
        (sum, item) => sum + (item.consumedPerDay || 0) * item.priceBid,
        0
    );
    const keyDataBid = calculateKeyCosts(playerData.loot, lootDuration, { side: 'bid' });
    // Keys bought at the ask because nobody bids for them. A crafted key is priced from its materials instead,
    // and a custom price or an Iron Cow value is not read off the book at all
    const offBook = (row) =>
        Boolean(ironCowBook(row.itemHrid)) ||
        getItemPriceInfo(row.itemHrid, { mode: 'bid', context: 'profit', side: 'buy' })?.source === 'custom';
    const hasBid = (row) => {
        const quote = marketAPI.getPrice(row.itemHrid);
        return quote?.bid > 0 && !quote.bidEstimated;
    };
    const crafted = (row) => row.keyCost?.cheaper === 'craft';
    const keysBidFromAsk = keyDataBid.breakdown.filter((row) => !crafted(row) && !offBook(row) && !hasBid(row)).length;
    // Keys the key setting itself priced at bid, for the panel's ask-cost cases to say so
    const keysAtBid =
        keyData.pricingMode === 'bid'
            ? keyBreakdown.filter((row) => crafted(row) || (!offBook(row) && hasBid(row))).length
            : 0;

    // Calculate total experience
    const totalExp = calculateTotalExperience(playerData.experience);

    // Calculate experience per hour
    const expPerHour = duration > 0 ? (totalExp / duration) * 3600 : 0;

    // Calculate deaths per hour
    const deathsPerHour = duration > 0 ? (playerData.deathCount / duration) * 3600 : 0;

    // Format loot list
    const lootList = formatLootList(playerData.loot);

    return {
        name: playerData.name,
        income: {
            ask: income.ask,
            bid: income.bid,
            value: income.value,
        },
        dailyIncome: {
            ask: dailyIncomeAsk,
            bid: dailyIncomeBid,
            value: dailyIncomeValue,
        },
        consumableCosts,
        consumableBreakdown,
        dailyConsumableCosts,
        dailyConsumableCostsValue,
        dailyConsumableCostsBid,
        keyCosts,
        dailyKeyCosts,
        dailyKeyCostsBid: keyDataBid.dailyCost,
        unpricedKeysBid: keyDataBid.unpriced,
        keysBidFromAsk,
        keysAtBid,
        keyBreakdown,
        // Keys the run used that nothing prices: left out of the key costs, so the profit reads high
        unpricedKeys: keyData.unpriced,
        keyPricingMode,
        dailyProfit: {
            ask: dailyProfitAsk,
            bid: dailyProfitBid,
            value: dailyProfitValue,
        },
        totalExp,
        expPerHour,
        deathCount: playerData.deathCount,
        deathsPerHour,
        lootList,
        incomeItems,
        // How many kinds of drop each side of `income` leaves out, wholly or in part
        unpricedDrops: {
            ask: incomeItems.filter((item) => item.unpriced.ask).length,
            bid: incomeItems.filter((item) => item.unpriced.bid).length,
        },
        incomeBreakdown: incomeBreakdownData.breakdown,
        isDungeonRun: incomeBreakdownData.isDungeonRun,
        chestLuckAdjustments,
        duration,
        // What chests and keys were rated over, for the key countdowns to use the same clear rate
        lootDuration,
    };
}

/**
 * Calculate statistics for all players
 * @param {Object} combatData - Combat data from data collector
 * @param {number|null} durationSeconds - Combat duration in seconds (from DOM or null)
 * @returns {Array} Array of player statistics
 */
export function calculateAllPlayerStats(combatData, durationSeconds = null) {
    if (!combatData || !combatData.players) {
        return [];
    }

    // Calculate encounters per hour (EPH)
    const duration = durationSeconds || combatData.durationSeconds || 0;
    const battleId = combatData.battleId || 1;
    const encountersPerHour = duration > 0 ? (3600 * (battleId - 1)) / duration : 0;

    return combatData.players.map((player) => {
        const stats = calculatePlayerStats(player, durationSeconds);
        // Add EPH and formatted duration to each player's stats
        stats.encountersPerHour = encountersPerHour;
        stats.durationFormatted = formatDuration(duration);
        return stats;
    });
}

/**
 * Format duration in seconds to human-readable format
 * @param {number} seconds - Duration in seconds
 * @returns {string} Formatted duration (e.g., "1h 23m", "3d 12h", "2mo 15d")
 */
function formatDuration(seconds) {
    if (!seconds || seconds <= 0) {
        return '0s';
    }

    if (seconds < 60) return `${Math.floor(seconds)}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    if (seconds < 86400) {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }

    // Days
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    if (d >= 365) {
        const years = Math.floor(d / 365);
        const days = d % 365;
        if (days >= 30) {
            const months = Math.floor(days / 30);
            return `${years}y ${months}mo`;
        }
        return days > 0 ? `${years}y ${days}d` : `${years}y`;
    }
    if (d >= 30) {
        const months = Math.floor(d / 30);
        const days = d % 30;
        return days > 0 ? `${months}mo ${days}d` : `${months}mo`;
    }
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
}
