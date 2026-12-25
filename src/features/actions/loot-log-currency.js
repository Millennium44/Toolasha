/**
 * Loot log valuation of the currencies the marketplace has no order book for.
 *
 * Cowbells, the four dungeon tokens, labyrinth tokens and task tokens never
 * trade, so a market lookup prices them at nothing and a loot log that sums
 * item value leaves them out. This only routes to the valuations Toolasha
 * already uses elsewhere; it prices nothing itself:
 *
 * - cowbell: the bag's sell price after the bag's 18% tax, over 10
 * - dungeon tokens: the best token-shop line's quote after market tax
 * - labyrinth tokens: the best labyrinth shop line's quote after market tax
 * - guild tokens: the best Guild Shop credit exchange, read at the column's side (`explainGuildTokenValue`)
 * - task tokens: the best Task Shop line plus the Task Point it grants (`valueTaskRewards`, as task profit)
 *
 * The loot log keeps ask and bid totals side by side, so every figure here is asked for one
 * side of the book. Task tokens are the exception: their valuation goes through the expected
 * value calculator, which exposes only the user's pricing mode, so both sides get that figure.
 */

import expectedValueCalculator from '../market/expected-value-calculator.js';
import { calculateTaskTokenValue, valueTaskRewards } from '../tasks/task-profit-calculator.js';
import {
    calculateDungeonTokenValue,
    calculateDungeonTokenValueDetail,
    calculateLabyrinthTokenValueDetail,
    DUNGEON_TOKEN_HRIDS,
} from '../../utils/token-valuation.js';
import { explainGuildTokenValue, isGuildTokenHrid } from '../guild/guild-token-value.js';
import { getItemPrice, getItemPriceInfo } from '../../utils/market-data.js';
import { calculatePriceAfterTax, calculateValueAfterTax } from '../../utils/profit-helpers.js';
import { COWBELL_BAG_HRID, COWBELL_BAG_TAX } from '../../utils/profit-constants.js';

const LABYRINTH_TOKEN_HRID = '/items/labyrinth_token';
const TASK_TOKEN_HRID = '/items/task_token';
const COWBELL_HRID = '/items/cowbell';

/**
 * Whether an item is one of the non-market currencies this module values.
 * @param {string} baseHrid - Item HRID without an enhancement suffix
 * @returns {boolean} True for a currency valued here
 */
export function isNonMarketCurrency(baseHrid) {
    return (
        baseHrid === COWBELL_HRID ||
        DUNGEON_TOKEN_HRIDS.has(baseHrid) ||
        baseHrid === LABYRINTH_TOKEN_HRID ||
        baseHrid === TASK_TOKEN_HRID ||
        isGuildTokenHrid(baseHrid)
    );
}

/**
 * Start the expected-value calculator if it is not running. A loot log redraw values many
 * task-token rows before the calculator finishes; the calculator shares one in-flight start
 * between every caller, so these calls join it rather than each enqueueing another full
 * pass and completion event. A start that failed (no data yet) can be retried by a later valuation.
 */
async function startExpectedValueCalculator() {
    if (expectedValueCalculator.isInitialized) return;
    try {
        await expectedValueCalculator.initialize?.();
    } catch (error) {
        console.error('[LootLogCurrency] Expected value start failed:', error);
    }
}

/**
 * Coins one unit of a non-market currency is worth, already net of any tax
 * (so callers must not tax it again).
 * @param {string} baseHrid - Item HRID without an enhancement suffix
 * @param {'ask'|'bid'} [side] - Which side of the book to quote, matching the loot log column being filled
 * @returns {number|null} Coins per unit; null when the item is not such a
 *   currency or nothing can price it yet (callers fall back to the market)
 */
export function resolveCurrencyValue(baseHrid, side = 'ask') {
    if (!isNonMarketCurrency(baseHrid)) return null;

    const bookSide = side === 'bid' ? 'bid' : 'ask';
    let value = null;
    if (baseHrid === COWBELL_HRID) {
        // A tenth of the bag after the bag's own tax. Read directly rather than through the
        // expected-value chain, whose "include cowbells" toggle is about container EV, not loot
        const bag = getItemPrice(COWBELL_BAG_HRID, { mode: bookSide });
        value = bag > 0 ? calculatePriceAfterTax(bag, COWBELL_BAG_TAX) / 10 : null;
    } else if (baseHrid === TASK_TOKEN_HRID) {
        // Task tokens price through the expected-value calculator, which only the tooltip EV
        // feature starts; the loot log must not depend on that display being on. Its shop
        // valuation takes no side, so the ask and bid columns share the one figure
        startExpectedValueCalculator();
        // The same valuation task profit uses (`valueTaskRewards`): each token rewarded also earns a Task
        // Point toward Purple's Gift, so one token is its shop value plus the gift share
        value = valueTaskRewards(calculateTaskTokenValue(), { tokens: 1 });
    } else if (isGuildTokenHrid(baseHrid)) {
        // Its best credit exchange. An exchange rate nobody read off the Guild Shop is only the
        // setting's guess, so (as net worth does) it stays unpriced rather than moving the total
        const valuation = explainGuildTokenValue(bookSide);
        value = valuation?.assumed ? null : valuation?.gold;
    } else if (baseHrid === LABYRINTH_TOKEN_HRID) {
        // The best shop reward's market quote: a sale of it pays the market tax
        const quote = calculateLabyrinthTokenValueDetail(undefined, undefined, bookSide)?.value;
        value = quote > 0 ? calculateValueAfterTax(quote) : null;
    } else {
        // The token is worth its best shop item, and turning that into coins is a market sale that
        // pays the tax (the expected-value chain leaves it untaxed for its own purposes). Iron Cow
        // characters sell nothing on the market; calculateValueAfterTax already waives it for them. A per-token
        // share of a listing is a fraction, so it is not floored like one
        const quote = calculateDungeonTokenValue(baseHrid, undefined, undefined, bookSide);
        value = quote > 0 ? calculateValueAfterTax(quote) : null;
    }
    return value > 0 ? value : null;
}

/**
 * Whether the coins {@link resolveCurrencyValue} gives for a task or dungeon token or a loose cowbell are a guess: the
 * best shop item, its contents (or the bag) has no listing and no custom price, so the game's value map stands in.
 * @param {string} baseHrid - Item HRID without an enhancement suffix
 * @param {'ask'|'bid'} [side] - The book side the loot log column quotes, as for {@link resolveCurrencyValue}
 * @returns {boolean} True when the token's value is a value-map stand-in
 */
export function isCurrencyValueGuessed(baseHrid, side = 'ask') {
    const bookSide = side === 'bid' ? 'bid' : 'ask';
    // A cowbell is a tenth of the bag: the same bag price resolveCurrencyValue reads
    if (baseHrid === COWBELL_HRID) return Boolean(getItemPriceInfo(COWBELL_BAG_HRID, { mode: bookSide })?.estimated);
    // The best Task Shop chest or the gift share holds a value-map price
    if (baseHrid === TASK_TOKEN_HRID) {
        const token = calculateTaskTokenValue();
        return Boolean(token?.isEstimated || token?.giftIsEstimated);
    }
    if (!DUNGEON_TOKEN_HRIDS.has(baseHrid)) return false;
    return Boolean(calculateDungeonTokenValueDetail(baseHrid, undefined, undefined, bookSide)?.estimated);
}
