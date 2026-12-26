/**
 * What the Star Fruit loop earns an iron cow, and what that buys in cowbells.
 *
 * ## The one constraint that shapes everything here
 *
 * An iron cow cannot sell on the marketplace. It can only *buy* — and in
 * practice only cowbells. So every market sell price in the repository is the
 * wrong number for this loop: nothing in it is ever sold. The fruit is
 * decomposed, the essence is coinified, and the only gold that exists comes out
 * of coinify, whose output is `sellPrice × bulkMultiplier × 5` — the game's own
 * vendor formula, not a market quote.
 *
 * This module therefore reads three things and only three things out of the
 * calculators it composes:
 *
 *  - **rates** — items and actions per hour, which are price-independent;
 *  - **coinify's coin output**, which is the vendor formula above;
 *  - **the decompose coin fee**, from `utils/alchemy-fees.js`.
 *
 * It never reads `profitPerHour`, `revenuePerHour`, `materialCost` or any
 * `dropRevenues[].price` off those results, because every one of those is a
 * market valuation of something this character cannot sell. `loopBasis()` says
 * so in one line for anything that wants to check, and the tests assert it by
 * moving every market price and watching the loop not move.
 *
 * ## Why the loop is costed per fruit and not per hour
 *
 * The three actions do not run at once. They queue, and the queue runs one at a
 * time, so an hour of "the loop" is an hour split between foraging, decomposing
 * and coinifying in whatever ratio keeps the fruit moving. The honest unit is
 * therefore one fruit all the way through: the time it takes to forage, the time
 * to decompose, the time to coinify what came out, and the coins at the end.
 * Gold per hour is that divided by that.
 *
 * ## Why no catalyst
 *
 * The alchemy calculator's default is a search over six catalyst-and-tea
 * combinations, priced at market. An iron cow cannot buy a catalyst, so a quote
 * that assumes one is a quote for a loop it cannot run. The success rates are the
 * ones the calculator gives for no catalyst and the drinks it priced the action
 * with (the page's resolved loadout or slotted teas) — teas being self-brewed, and
 * so free. Catalysts found as drops only make the real thing better than this figure.
 *
 * The speed comes from the same setup. Both calculators are asked for the forced
 * no-catalyst combination (`catalystChoice: 'none'`), which keeps the slotted teas
 * and never searches by market profit, so a tea's or a catalyst's price cannot
 * switch the teas off and change the loop's rate.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import { calculateGatheringProfit } from '../actions/gathering-profit.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { getItemPriceInfo, getPricingMode } from '../../utils/market-data.js';
import { HOURS_PER_DAY } from '../../utils/profit-constants.js';
import { LOW_GOLD_BUFFER } from './coin-reserve.js';
import { resolveLoopItems } from './loop-items.js';

/** Alchemy is paid for in gold, and a loop that runs dry stops. */
export { LOW_GOLD_BUFFER };

/** Decompose, coinify, forage — the loop does not close with fewer. */
export const LOOP_QUEUE_SLOTS = 3;

/**
 * The offline window the plan assumes.
 *
 * Nothing in `init_client_data` or in anything the websocket reports states the
 * account's offline cap, so this is the plan's own figure and is labelled as an
 * assumption wherever it is shown. If the game ever starts reporting it,
 * `offlineWindow()` is the one place to teach.
 */
export const ASSUMED_OFFLINE_HOURS = 16;

const COIN = '/items/coin';
/** `catalystChoice` for the calculators: the forced no-catalyst, live-tea setup */
const NO_CATALYST = 'none';
const COWBELL_BAG = '/items/bag_of_10_cowbells';
const COWBELLS_PER_BAG = 10;
const HOURS_PER_WEEK = 168;

/**
 * The one line that says what the loop's gold is made of.
 *
 * Exists to be asserted against: a change that starts valuing any part of this
 * loop at a market sell price has to come through here and say so.
 *
 * @returns {{gold: string, sells: boolean, note: string}}
 */
export function loopBasis() {
    return {
        gold: 'coinify',
        sells: false,
        note: 'An iron cow sells nothing. All gold in this loop is coinify output at the vendor formula.',
    };
}

/**
 * The offline window, and whether it is known or assumed.
 * @returns {{hours: number, assumed: boolean}}
 */
export function offlineWindow() {
    // The game reports the cap itself (`characterInfo.offlineHourCap`: 20 h base plus any bought upgrades)
    const reported = dataManager.getOfflineHourCap();
    if (typeof reported === 'number' && reported > 0) return { hours: reported, assumed: false };
    return { hours: ASSUMED_OFFLINE_HOURS, assumed: true };
}

/**
 * What a cowbell costs: a tenth of a bag of ten, the only way the market sells them.
 *
 * @param {Object} [options] - `buyNow: true` for a purchase made this moment: the ask, whatever
 *   the profit pricing mode (which may be the bid, a price to wait for rather than one to take)
 * @returns {{price: number|null, source: 'bag'|null, bag: number|null, pricingMode: string,
 *   quoted: boolean}} `price` and `bag` are per bell; null with no bag price. `quoted` when the price
 *   is a real listing (or the player's own override), not a value-map estimate for an empty book
 */
export function cowbellPricing({ buyNow = false } = {}) {
    // 'buy' side, because buying cowbells is the only market act available. The book's quote even
    // under an Iron Cow valuation setting: that values loot, but these bags are bought for coins.
    const info = getItemPriceInfo(COWBELL_BAG, {
        context: 'profit',
        side: 'buy',
        marketQuote: true,
        ...(buyNow ? { mode: 'ask' } : {}),
    });
    const bag = info?.price;
    const pricingMode = buyNow ? 'ask' : getPricingMode('profit', 'buy');

    const perBellFromBag = typeof bag === 'number' && bag > 0 ? bag / COWBELLS_PER_BAG : null;
    return {
        price: perBellFromBag,
        source: perBellFromBag === null ? null : 'bag',
        bag: perBellFromBag,
        pricingMode,
        quoted: perBellFromBag !== null && (info.source === 'book' || info.source === 'custom'),
    };
}

/**
 * Bells earned by a gold rate, at a bell price.
 * @param {number} goldPerHour - What the loop earns
 * @param {number|null} bellPrice - Gold per bell
 * @returns {{perHour: number, perDay: number, perWeek: number}|null} Null with no bell price
 */
export function bellsFrom(goldPerHour, bellPrice) {
    if (!Number.isFinite(goldPerHour) || !Number.isFinite(bellPrice) || bellPrice <= 0) return null;
    const perHour = goldPerHour / bellPrice;
    return {
        perHour,
        perDay: perHour * HOURS_PER_DAY,
        perWeek: perHour * HOURS_PER_WEEK,
    };
}

/**
 * Cost the loop, one fruit at a time.
 *
 * Composes three existing calculators and takes only their rates and coinify's
 * coin output from them — see the module doc for why anything else would be the
 * wrong number for an iron cow.
 *
 * @returns {Promise<Object|null>} The loop, or null when it cannot be costed
 */
export async function calculateStarfruitLoop() {
    try {
        const items = resolveLoopItems();
        if (!items) return null;

        const foraging = await calculateGatheringProfit(items.forageActionHrid, { keepSellTax: true });
        // One setup whatever the market says: no catalyst, and the teas the character has slotted. The
        // default search picks tea or no tea, and a catalyst, by market-priced profit, which would change
        // the loop's speed with the price of a tea or a catalyst an iron cow never buys.
        const decompose = alchemyProfitCalculator.calculateDecomposeProfit(
            items.starfruitHrid,
            0,
            false,
            null,
            null,
            NO_CATALYST
        );
        const coinify = alchemyProfitCalculator.calculateCoinifyProfit(
            items.essenceHrid,
            0,
            false,
            null,
            null,
            NO_CATALYST
        );

        const missing = [];
        if (!foraging) missing.push(`foraging ${items.starfruitName}`);
        if (!decompose) missing.push(`decomposing ${items.starfruitName}`);
        if (!coinify) missing.push(`coinifying ${items.essenceName}`);
        if (missing.length) return { items, missing, basis: loopBasis() };

        // Rate only. The revenue on this object is a market valuation of fruit
        // that is never sold.
        const fruitOutput = foraging.baseOutputs?.find((output) => output.itemHrid === items.starfruitHrid);
        const fruitPerHour = fruitOutput?.itemsPerHour || 0;
        // What one *queued* forage action yields. The game's count box is a
        // count of completions, and efficiency buys extra completions per unit
        // of time rather than extra yield per completion — so the per-action
        // yield is efficiency-free and the actions per hour carry it.
        const fruitPerForageAction = fruitOutput?.itemsPerAction || 0;
        const forageActionsPerHour = (foraging.actionsPerHour || 0) * (foraging.efficiencyMultiplier || 1);

        const decomposeRate = decompose.successRate || 0;
        const coinifyRate = coinify.successRate || 0;

        const decomposeActionsPerHour = decompose.actionsPerHour || 0;
        const coinifyActionsPerHour = coinify.actionsPerHour || 0;

        // Straight from game data: how much essence one fruit becomes, and how
        // much essence one coinify consumes.
        const essencePerSuccess = items.essencePerDecompose;
        const coinifyBulk =
            dataManager.getItemDetails(items.essenceHrid)?.alchemyDetail?.bulkMultiplier ||
            coinify.requirementCosts?.find((cost) => cost.itemHrid === items.essenceHrid)?.count ||
            1;
        // How many fruit one decompose action swallows — two, for Star Fruit,
        // whose Decompose panel reads "Uses 2 items per action". Read rather
        // than assumed, and used in two places that must stay in step: the
        // per-fruit time below divides one action's duration by it, and
        // {@link balanceBatch} turns it into a queue count, where being wrong
        // means asking for fruit the forage leg never grew.
        const decomposeBulk =
            dataManager.getItemDetails(items.starfruitHrid)?.alchemyDetail?.bulkMultiplier ||
            decompose.requirementCosts?.find((cost) => cost.itemHrid === items.starfruitHrid)?.count ||
            1;

        // The vendor formula, taken off the calculator rather than restated.
        const coinsPerSuccess = coinify.dropRevenues?.find((drop) => drop.itemHrid === COIN)?.count || 0;

        // The only gold the loop spends. Coinify is free (see utils/alchemy-fees.js).
        const decomposeFee = getAlchemyCoinCost(dataManager.getItemDetails(items.starfruitHrid), 'decompose');

        if (fruitPerHour <= 0 || decomposeActionsPerHour <= 0 || coinifyActionsPerHour <= 0) {
            return { items, missing: ['a rate for one of the three actions'], basis: loopBasis() };
        }

        // One fruit, all the way through.
        const forageHours = 1 / fruitPerHour;
        // One action feeds `decomposeBulk` fruit, so a fruit owes a share of it
        // and not the whole thing — the same division coinify already does two
        // lines down. A zero or missing multiplier falls back to one action per
        // fruit rather than to Infinity.
        const decomposeHours = 1 / decomposeActionsPerHour / (decomposeBulk > 0 ? decomposeBulk : 1);
        // Not divided by bulk: `decomposeItems[].count` is stated per fruit (the
        // game's panel shows count × bulk as the action's output), so ten
        // essence at a 60% success rate is six essence a fruit however the
        // action is sized.
        const essencePerFruit = essencePerSuccess * decomposeRate;
        const coinifyActionsPerFruit = coinifyBulk > 0 ? essencePerFruit / coinifyBulk : 0;
        const coinifyHours = coinifyActionsPerFruit / coinifyActionsPerHour;

        const goldInPerFruit = coinifyActionsPerFruit * coinsPerSuccess * coinifyRate;
        // `getAlchemyCoinCost` returns the fee for one ACTION with the bulk
        // multiplier already folded in, so charging it whole to a single fruit
        // bills a bulk-2 item twice over. This used to cancel out by accident:
        // `decomposeHours` was inflated by the same factor, so the fee-per-hour
        // came out right for the wrong reason. Now that the time leg divides by
        // bulk, this one has to as well or the fee rate is overstated instead.
        const goldOutPerFruit = decomposeBulk > 0 ? decomposeFee / decomposeBulk : decomposeFee;
        const netPerFruit = goldInPerFruit - goldOutPerFruit;

        const hoursPerFruit = forageHours + decomposeHours + coinifyHours;
        const goldPerHour = hoursPerFruit > 0 ? netPerFruit / hoursPerFruit : 0;

        const bells = cowbellPricing();

        return {
            items,
            missing: [],
            basis: loopBasis(),

            // What the loop is doing
            fruitPerHour,
            fruitPerForageAction,
            forageActionsPerHour,
            decomposeBulk,
            essencePerFruit,
            decomposeRate,
            coinifyRate,
            decomposeActionsPerHour,
            coinifyActionsPerHour,
            coinifyBulk,
            coinsPerSuccess,

            // What one fruit is worth, and what it costs in time
            goldInPerFruit,
            goldOutPerFruit,
            netPerFruit,
            hoursPerFruit,
            timeShare: {
                forage: hoursPerFruit > 0 ? forageHours / hoursPerFruit : 0,
                decompose: hoursPerFruit > 0 ? decomposeHours / hoursPerFruit : 0,
                coinify: hoursPerFruit > 0 ? coinifyHours / hoursPerFruit : 0,
            },

            // What that is per hour, and in bells
            goldPerHour,
            goldPerDay: goldPerHour * HOURS_PER_DAY,
            alchemyFeePerHour: hoursPerFruit > 0 ? goldOutPerFruit / hoursPerFruit : 0,
            bellPrice: bells.price,
            bellPricing: bells,
            bells: bellsFrom(goldPerHour, bells.price),

            // The convention the rest of the script prints prices under
            pricingMode: config.getSettingValue('profitCalc_pricingMode', 'hybrid'),
            computedAt: Date.now(),
        };
    } catch (error) {
        console.error('[IronCow] Could not cost the Star Fruit loop:', error);
        return null;
    }
}

/**
 * The bells a stretch of the loop earns.
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {number} hours - How long the loop runs
 * @returns {number|null} Bells, or null when there is no bell price to convert at
 */
export function bellsForHours(loop, hours) {
    const price = loop?.bellPrice;
    if (!Number.isFinite(price) || price <= 0) return null;
    if (!Number.isFinite(hours) || hours <= 0) return null;
    return ((loop.goldPerHour || 0) * hours) / price;
}

/**
 * How long the loop must run to buy a number of bells — the exact inverse of
 * {@link bellsForHours}, so the panel's two fields can each fill the other in
 * without either drifting.
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {number} bells - The target
 * @returns {number|null} Hours, or null with no bell price or no gold rate
 */
export function hoursForBells(loop, bells) {
    const price = loop?.bellPrice;
    const goldPerHour = loop?.goldPerHour || 0;
    if (!Number.isFinite(price) || price <= 0 || goldPerHour <= 0) return null;
    if (!Number.isFinite(bells) || bells <= 0) return null;
    return (bells * price) / goldPerHour;
}

/**
 * Size one batch of the three actions so the batch feeds itself.
 *
 * The three queue slots are not interchangeable: the decompose leg eats what
 * the forage leg grew and the coinify leg eats what the decompose leg made, so
 * three counts picked independently leave the queue either idle or holding
 * actions with nothing to work on. This sizes the forage leg to the duration
 * asked for and then sizes each following leg to what the one before it
 * actually produced, in *actions* rather than items — an alchemy action
 * consumes `bulkMultiplier` items at a time, so the two are not the same
 * number.
 *
 * ## Rounding
 *
 * The forage leg rounds to nearest (nothing upstream constrains it) and never
 * goes below one action. Every leg after it rounds **down**: a leg that asked
 * for more than the leg before it produced would run out and stall, while one
 * that asks for less leaves fruit or essence over, and leftovers roll into the
 * next batch of an endless loop. The essence figure is the *expected* yield —
 * decompose is a success rate, not a certainty — so an unlucky run leaves the
 * last few coinify actions short rather than the queue stalling early.
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {number} hours - How long the batch should keep the queue busy
 * @returns {{hours: number, requestedHours: number, forageActions: number, decomposeActions: number,
 *   coinifyActions: number, fruit: number, essence: number, gold: number, bells: number|null}|null}
 *   The batch, or null when the loop cannot be costed or the duration is not a duration
 */
export function balanceBatch(loop, hours) {
    if (!loop || loop.missing?.length) return null;
    if (!Number.isFinite(hours) || hours <= 0) return null;

    const hoursPerFruit = loop.hoursPerFruit || 0;
    const fruitPerForageAction = loop.fruitPerForageAction || 0;
    const decomposeBulk = loop.decomposeBulk || 1;
    const coinifyBulk = loop.coinifyBulk || 1;
    if (hoursPerFruit <= 0 || fruitPerForageAction <= 0) return null;

    const forageActions = Math.max(1, Math.round(hours / hoursPerFruit / fruitPerForageAction));
    const fruit = forageActions * fruitPerForageAction;
    const decomposeActions = Math.floor(fruit / decomposeBulk);
    const essence = decomposeActions * decomposeBulk * (loop.essencePerFruit || 0);
    const coinifyActions = Math.floor(essence / coinifyBulk);

    // Read back rather than assumed: what the queue is actually busy for is the
    // three rounded counts at their own rates, not the duration that was asked
    // for, and it is the read-back figure the panel quotes and prices.
    const covered =
        forageActions / (loop.forageActionsPerHour || Infinity) +
        decomposeActions / (loop.decomposeActionsPerHour || Infinity) +
        coinifyActions / (loop.coinifyActionsPerHour || Infinity);

    return {
        hours: covered,
        requestedHours: hours,
        forageActions,
        decomposeActions,
        coinifyActions,
        fruit,
        essence,
        gold: (loop.goldPerHour || 0) * covered,
        bells: bellsForHours(loop, covered),
    };
}

/**
 * Shrink a batch by what the character already holds.
 *
 * The walk should queue what is missing, not the loop from scratch: Star Fruit
 * on hand needs no foraging, and foraging essence on hand needs no decomposing.
 * Coinify is untouched either way, since `balanceBatch` already sized it to the
 * total essence the batch needs, held or freshly decomposed. Essence on hand
 * also takes off the foraging that would have fed the decomposes it replaces:
 * fruit nobody decomposes earns nothing and only keeps the queue busy longer.
 *
 * Never below zero: holdings larger than a leg zero that leg (`Math.min`
 * caps how many actions get credited at how many the leg had), and a leg the
 * walk sizes at nothing is a leg `buildQueueSteps` already knows to skip.
 *
 * When the loop's items could not be resolved, `readCharacterState` says so
 * explicitly with `holdingsCredited: false` (never left `undefined` — see its
 * own comment); nothing is credited then, because crediting a count off the
 * wrong item would be worse than crediting nothing, and the batch comes back
 * with a note saying so, the same way `alchemyTargetAssumed` qualifies the
 * plan when the same lookup fails. A `state` that simply has nothing to say
 * about holdings (`holdingsCredited` left `undefined`, as an older or a
 * fixture caller might) credits nothing too, but silently — that is a caller
 * not answering the question, not the game answering "no".
 *
 * @param {Object|null} batch - From {@link balanceBatch}
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {Object|null} state - From `readCharacterState` (`starfruitHeld`, `essenceHeld`,
 *   `holdingsCredited`)
 * @returns {Object|null} The batch, `forageActions`/`decomposeActions` reduced, `hours`/`gold`/`bells`
 *   read back off the reduced counts when anything was credited (`requestedHours` keeps the ask), `fruit`
 *   and `essence` then being what the bag (`held`) plus the legs ahead supply, and a
 *   `credits` array of `{item, name, amount, actionsSaved}` describing what was credited; a `holdingsNote`
 *   instead when holdings were explicitly not resolvable; or `batch` unchanged when there is
 *   nothing to credit against
 */
export function applyHoldings(batch, loop, state) {
    if (!batch || !loop) return batch;

    if (state?.holdingsCredited === false) {
        return {
            ...batch,
            credits: [],
            holdingsNote: 'The loop items could not be resolved, so what you already hold was not credited.',
        };
    }

    const fruitPerForageAction = loop.fruitPerForageAction || 0;
    const decomposeBulk = loop.decomposeBulk || 1;
    const essencePerDecomposeAction = decomposeBulk * (loop.essencePerFruit || 0);

    let forageActions = batch.forageActions;
    let decomposeActions = batch.decomposeActions;
    const credits = [];

    const starfruitHeld = state?.starfruitHeld || 0;
    const essenceHeld = state?.essenceHeld || 0;
    const decomposeSaved =
        essenceHeld > 0 && essencePerDecomposeAction > 0
            ? Math.min(decomposeActions, Math.floor(essenceHeld / essencePerDecomposeAction))
            : 0;
    decomposeActions -= decomposeSaved;

    if (starfruitHeld > 0 && fruitPerForageAction > 0) {
        const actionsSaved = Math.min(forageActions, Math.floor(starfruitHeld / fruitPerForageAction));
        if (actionsSaved > 0) {
            forageActions -= actionsSaved;
            credits.push({
                item: 'starfruit',
                name: loop.items?.starfruitName || 'Star Fruit',
                amount: starfruitHeld,
                actionsSaved,
            });
        }
    }

    if (decomposeSaved > 0) {
        // Only the fruit the remaining decomposes eat still has to be foraged
        const fruitNeeded = Math.max(0, decomposeActions * decomposeBulk - starfruitHeld);
        const forageNeeded =
            fruitPerForageAction > 0 ? Math.ceil(fruitNeeded / fruitPerForageAction - 1e-9) : forageActions;
        const forageSaved = Math.max(0, forageActions - forageNeeded);
        forageActions -= forageSaved;
        credits.push({
            item: 'essence',
            name: loop.items?.essenceName || 'essence',
            amount: essenceHeld,
            actionsSaved: decomposeSaved + forageSaved,
        });
    }

    if (!credits.length) return { ...batch, forageActions, decomposeActions, credits, holdingsNote: '' };

    // `hours`, `gold` and `bells` from `balanceBatch` describe the uncredited counts.
    // Once a leg shrinks they must be read back off the counts that remain: 1,028K
    // held essence zeroes forage and decompose, and the coinify leg left over runs
    // a few hours of a 16-hour request and spends no decompose fee.
    const hours =
        forageActions / (loop.forageActionsPerHour || Infinity) +
        decomposeActions / (loop.decomposeActionsPerHour || Infinity) +
        batch.coinifyActions / (loop.coinifyActionsPerHour || Infinity);
    const gold =
        batch.coinifyActions * (loop.coinsPerSuccess || 0) * (loop.coinifyRate || 0) -
        decomposeActions * decomposeBulk * (loop.goldOutPerFruit || 0);
    const bellPrice = loop.bellPrice;
    const bells = Number.isFinite(bellPrice) && bellPrice > 0 ? gold / bellPrice : null;

    // What feeds the two alchemy legs now, for the lines that quote it. Essence too little to save a
    // decompose is not part of the sizing, so it is not counted
    const held = { fruit: starfruitHeld, essence: decomposeSaved > 0 ? essenceHeld : 0 };
    const fruit = held.fruit + forageActions * fruitPerForageAction;
    const essence = decomposeActions * essencePerDecomposeAction + held.essence;

    return {
        ...batch,
        forageActions,
        decomposeActions,
        fruit,
        essence,
        held,
        hours,
        gold,
        bells,
        credits,
        holdingsNote: '',
    };
}

/**
 * The gold a set of legs earns, net of the decompose fee. An unpriced fee makes the figure unknown (null),
 * never free: a missing price read as 0 would overstate the gold and the bells.
 * @param {Object} loop - From `calculateStarfruitLoop`
 * @param {number} decomposeActions - Decompose actions
 * @param {number} coinifyActions - Coinify actions
 * @returns {number|null} Net gold, or null when the fee has no price
 */
function goldOfLegs(loop, decomposeActions, coinifyActions) {
    const fee = loop.goldOutPerFruit;
    if (decomposeActions > 0 && !Number.isFinite(fee)) return null;
    return (
        coinifyActions * (loop.coinsPerSuccess || 0) * (loop.coinifyRate || 0) -
        decomposeActions * (loop.decomposeBulk || 1) * (Number.isFinite(fee) ? fee : 0)
    );
}

/**
 * Size a batch that keeps the queue busy for the whole of `hours`, spending what is held first.
 *
 * {@link balanceBatch} sizes a batch as if starting from nothing and {@link applyHoldings} then
 * takes the held stock off it, which leaves the queue busy for less time than was asked. This
 * solves the other way round, from each leg's own time per action (`forageActionsPerHour`,
 * `decomposeActionsPerHour`, `coinifyActionsPerHour`, the same rates the rest of the loop
 * uses): held fruit and held essence go in first, and the forage leg is whatever is needed to
 * make up the rest of the time.
 *
 * For `F` forage actions the legs are
 * `D = floor((held + F * fruitPerForageAction) / bulk)` decomposes,
 * `C = floor((D * bulk * essencePerFruit + essenceHeld) / coinifyBulk)` coinifies, and the time is
 * `F / forageRate + D / decomposeRate + C / coinifyRate`. That is non-decreasing in `F`, so the
 * largest `F` whose time does not pass `hours` is found by bisection. The batch therefore
 * never runs past the time asked and falls short of it by at most one forage action's worth of
 * downstream work. Every leg rounds down, as in {@link balanceBatch}, so none asks for more input
 * than the leg before it makes (decompose is a success rate, so coinify is on expected essence).
 *
 * When what is held already fills more than `hours`, there is no forage leg and the batch is cut
 * to fit: held essence is coinified first (it earns without a fee), then as much fruit is
 * decomposed as the remaining time allows (again by bisection).
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {number} hours - How long the queue should stay busy
 * @param {Object|null} state - From `readCharacterState` (`starfruitHeld`, `essenceHeld`)
 * @returns {Object|null} A batch shaped like {@link balanceBatch}'s plus `fill`
 *   (`{fruitHeld, essenceHeld, scratchForage, trimmed}`), or null when it cannot be sized
 *   (the caller falls back to {@link balanceBatch} + {@link applyHoldings}); also null when the
 *   loop items could not be resolved (`holdingsCredited === false`), so the fallback can say so
 */
export function fillBatch(loop, hours, state) {
    if (!loop || loop.missing?.length) return null;
    if (!Number.isFinite(hours) || hours <= 0) return null;
    if (state?.holdingsCredited === false) return null;

    const fruitPerForageAction = loop.fruitPerForageAction || 0;
    const forageRate = loop.forageActionsPerHour || 0;
    const decomposeRate = loop.decomposeActionsPerHour || 0;
    const coinifyRate = loop.coinifyActionsPerHour || 0;
    if (!(fruitPerForageAction > 0 && forageRate > 0 && decomposeRate > 0 && coinifyRate > 0)) return null;
    const decomposeBulk = loop.decomposeBulk || 1;
    const coinifyBulk = loop.coinifyBulk || 1;
    const essencePerFruit = loop.essencePerFruit || 0;

    const EPS = 1e-9;
    const solve = (fruitHeld, essenceHeld) => {
        const legs = (forage) => {
            const fruit = fruitHeld + forage * fruitPerForageAction;
            const decompose = Math.floor(fruit / decomposeBulk);
            const essence = decompose * decomposeBulk * essencePerFruit + essenceHeld;
            const coinify = Math.floor(essence / coinifyBulk);
            const time = forage / forageRate + decompose / decomposeRate + coinify / coinifyRate;
            return { forage, decompose, coinify, fruit, essence, time };
        };
        if (legs(0).time <= hours + EPS) {
            let lo = 0;
            let hi = Math.ceil(hours * forageRate) + 1;
            while (lo < hi) {
                const mid = Math.ceil((lo + hi) / 2);
                if (legs(mid).time <= hours + EPS) lo = mid;
                else hi = mid - 1;
            }
            // Never an all-zero batch for a duration shorter than one chain: at least one action, as balanceBatch
            if (lo === 0 && legs(0).decompose + legs(0).coinify === 0) lo = 1;
            return { ...legs(lo), trimmed: false };
        }

        // Held stock alone is longer than the time asked: no forage, and only what fits
        const coinifyOf = (decompose) =>
            Math.floor((decompose * decomposeBulk * essencePerFruit + essenceHeld) / coinifyBulk);
        const timeOf = (decompose) => decompose / decomposeRate + coinifyOf(decompose) / coinifyRate;
        let decompose = 0;
        if (timeOf(0) <= hours + EPS) {
            let lo = 0;
            let hi = Math.floor(fruitHeld / decomposeBulk);
            while (lo < hi) {
                const mid = Math.ceil((lo + hi) / 2);
                if (timeOf(mid) <= hours + EPS) lo = mid;
                else hi = mid - 1;
            }
            decompose = lo;
        }
        const coinify = Math.min(coinifyOf(decompose), Math.floor(hours * coinifyRate + EPS));
        const fruit = fruitHeld;
        const essence = decompose * decomposeBulk * essencePerFruit + essenceHeld;
        return {
            forage: 0,
            decompose,
            coinify,
            fruit,
            essence,
            time: decompose / decomposeRate + coinify / coinifyRate,
            trimmed: true,
        };
    };

    const fruitHeld = Math.max(0, Math.floor(Number(state?.starfruitHeld) || 0));
    const essenceHeld = Math.max(0, Math.floor(Number(state?.essenceHeld) || 0));
    const picked = solve(fruitHeld, essenceHeld);
    const scratch = fruitHeld > 0 || essenceHeld > 0 ? solve(0, 0) : picked;

    const gold = goldOfLegs(loop, picked.decompose, picked.coinify);
    const bellPrice = loop.bellPrice;
    return {
        hours: picked.time,
        requestedHours: hours,
        forageActions: picked.forage,
        decomposeActions: picked.decompose,
        coinifyActions: picked.coinify,
        fruit: picked.fruit,
        essence: picked.essence,
        gold,
        bells: gold !== null && Number.isFinite(bellPrice) && bellPrice > 0 ? gold / bellPrice : null,
        credits: [],
        holdingsNote: '',
        fill: {
            fruitHeld,
            essenceHeld,
            scratchForage: scratch.forage,
            trimmed: picked.trimmed,
        },
    };
}

/**
 * The largest batch that uses ALL the Star Fruit held and forages none.
 *
 * The inverse of {@link balanceBatch}: that one starts from a duration and works out
 * the fruit it needs; this one starts from the fruit and works out the duration.
 * Forage is 0, decompose takes every fruit it can, and coinify takes the essence
 * that decompose is expected to make plus any essence already held.
 *
 * ## Rounding
 *
 * Decompose rounds **down** to whole actions (`floor(held / bulk)`), so it never asks
 * for more fruit than is held: an action without its input stops the queue. What is
 * left over is fewer than one action's input (`bulk - 1` at most), and is returned as
 * `max.leftoverFruit` for the panel to say. Coinify rounds down the same way, on the
 * *expected* essence (decompose is a success rate, as in {@link balanceBatch}), so a bad
 * run of decompose rolls can leave the last coinify actions without essence. They are the
 * last rows of the queue, so the queue then ends short rather than stalls midway, and a
 * Repeat ∞ coinify row simply runs for as much essence as there turns out to be.
 *
 * `starfruitHeld` and `essenceHeld` come from `readCharacterState`, which already takes
 * off what another plan has reserved, so a reserved stack is never spent here.
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {Object|null} state - From `readCharacterState`
 * @returns {{batch: Object|null, reason: string}} The batch (same shape as {@link applyHoldings}
 *   returns, plus `max`), or `batch: null` and a short reason the button can show
 */
export function maxBatch(loop, state) {
    if (!loop || loop.missing?.length) return { batch: null, reason: 'Cost the loop first.' };
    if (!state) return { batch: null, reason: 'Your inventory has not loaded yet.' };
    if (state.holdingsCredited === false) {
        return { batch: null, reason: 'The loop items could not be resolved, so what you hold is unknown.' };
    }

    const fruitName = loop.items?.starfruitName || 'Star Fruit';
    const decomposeBulk = loop.decomposeBulk || 1;
    const coinifyBulk = loop.coinifyBulk || 1;
    const fruitHeld = Math.max(0, Math.floor(Number(state.starfruitHeld) || 0));
    if (fruitHeld <= 0) return { batch: null, reason: `You hold no ${fruitName} to use.` };

    const decomposeActions = Math.floor(fruitHeld / decomposeBulk);
    if (decomposeActions <= 0) {
        return {
            batch: null,
            reason: `${fruitHeld} ${fruitName} is less than one decompose (${decomposeBulk} to an action).`,
        };
    }

    const fruitUsed = decomposeActions * decomposeBulk;
    const essenceHeld = Math.max(0, Math.floor(Number(state.essenceHeld) || 0));
    const essence = fruitUsed * (loop.essencePerFruit || 0) + essenceHeld;
    const coinifyActions = Math.floor(essence / coinifyBulk);

    const hours =
        decomposeActions / (loop.decomposeActionsPerHour || Infinity) +
        coinifyActions / (loop.coinifyActionsPerHour || Infinity);
    const gold = goldOfLegs(loop, decomposeActions, coinifyActions);
    const bellPrice = loop.bellPrice;
    const bells = gold !== null && Number.isFinite(bellPrice) && bellPrice > 0 ? gold / bellPrice : null;

    return {
        reason: '',
        batch: {
            hours,
            requestedHours: hours,
            forageActions: 0,
            decomposeActions,
            coinifyActions,
            fruit: fruitUsed,
            essence,
            gold,
            bells,
            credits: [],
            holdingsNote: '',
            max: {
                fruitName,
                fruitHeld,
                leftoverFruit: fruitHeld - fruitUsed,
                essenceHeld,
                // A Repeat infinity row spends real stock, so it stands for "all of it" only when the batch uses
                // all of what is physically in the bag: not when "Largest I can run" capped the fruit, and not
                // when another plan has claimed some (the held figure then sits below the owned one). An owned
                // figure the state does not carry is unknown, so counted.
                unlimited: {
                    decompose: Number.isFinite(state.starfruitOwned) && state.starfruitOwned === fruitHeld,
                    coinify: Number.isFinite(state.essenceOwned) && state.essenceOwned === essenceHeld,
                },
            },
        },
    };
}

/**
 * The batch the queue helper is showing, from the inputs that define it. One function for the panel, the
 * walk and the action-bar strip, so none of them can size a different batch from the same inputs. A read:
 * it changes nothing.
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {{max?: boolean, maxCap?: number|null, basis?: 'hours'|'bells', hours?: number}|null} spec - What
 *   the helper is set to
 * @param {Object|null} state - From `readCharacterState`
 * @returns {Object|null} The batch, or null when it cannot be sized (Max with nothing to use included)
 */
export function batchForSpec(loop, spec, state) {
    if (!loop || !spec) return null;
    if (spec.max) {
        const capped =
            state && Number.isFinite(spec.maxCap)
                ? { ...state, starfruitHeld: Math.min(state.starfruitHeld || 0, spec.maxCap) }
                : state;
        return maxBatch(loop, capped).batch;
    }
    if ((spec.basis || 'hours') === 'hours') {
        const filled = fillBatch(loop, spec.hours, state);
        if (filled) return filled;
    }
    const batch = balanceBatch(loop, spec.hours);
    return batch ? applyHoldings(batch, loop, state) : null;
}

/**
 * The largest batch the gold on hand can pay for.
 *
 * Decompose is the only leg that costs gold and it runs before any coinify income, so the gold a batch
 * needs at its lowest point is its decompose fees: `decomposeActions * bulk * goldOutPerFruit`. This
 * finds the largest batch whose fees fit in `available`, from the same {@link fillBatch} /
 * {@link maxBatch} sizing the helper shows, so the batch it returns is one the helper could have
 * shown for some duration.
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {Object|null} state - From `readCharacterState`
 * @param {number} available - Gold the batch may spend (never read as 0 when unknown: pass a number)
 * @param {Object} how
 * @param {boolean} [how.max] - Size from all the held fruit (Max) rather than from a duration
 * @param {number} [how.hours] - The duration to stay under, when not Max
 * @param {number} [how.queuedDecompose] - Decompose actions of this item already queued, whose fees are
 *   already in the queue's own need
 * @returns {{batch: Object|null, hours: number|null, reason: string}} `batch` null with a reason when
 *   the fee is not priced or not even one decompose is affordable
 */
export function affordableBatch(loop, state, available, { max = false, hours = 0, queuedDecompose = 0 } = {}) {
    const perFruit = loop?.goldOutPerFruit;
    if (!Number.isFinite(perFruit) || perFruit < 0) {
        return {
            batch: null,
            hours: null,
            reason: 'The decompose fee has no price, so what you can afford is unknown.',
        };
    }
    const perAction = (loop.decomposeBulk || 1) * perFruit;
    const purse = Number.isFinite(available) ? Math.max(0, available) : 0;
    // Decomposes already queued are paid for in the queue's own fees, so they do not use up `available`
    const maxActions =
        perAction > 0 ? Math.floor(purse / perAction + 1e-9) + Math.max(0, queuedDecompose || 0) : Infinity;

    if (max) {
        const bulk = loop.decomposeBulk || 1;
        const capped = Number.isFinite(maxActions)
            ? { ...state, starfruitHeld: Math.min(Math.floor(Number(state?.starfruitHeld) || 0), maxActions * bulk) }
            : state;
        if (Number.isFinite(maxActions) && maxActions < 1 && Math.floor(Number(state?.starfruitHeld) || 0) > 0) {
            // The fruit is there; it is the gold that is short, and the reason has to say so
            return { batch: null, hours: null, reason: 'The gold on hand does not cover even one decompose fee.' };
        }
        const { batch, reason } = maxBatch(loop, capped);
        return { batch, hours: batch ? batch.hours : null, reason: batch ? '' : reason };
    }

    const whole = fillBatch(loop, hours, state);
    if (!whole) return { batch: null, hours: null, reason: 'This loop cannot be sized into a batch.' };
    if (whole.decomposeActions <= maxActions) return { batch: whole, hours, reason: '' };

    // Decompose fees grow with the hours, so bisect for the longest duration whose fees still fit
    let lo = 0;
    let hi = hours;
    for (let step = 0; step < 60; step++) {
        const mid = (lo + hi) / 2;
        const probe = mid > 0 ? fillBatch(loop, mid, state) : null;
        if (probe && probe.decomposeActions <= maxActions) lo = mid;
        else hi = mid;
    }
    const batch = lo > 0 ? fillBatch(loop, lo, state) : null;
    if (!batch || batch.forageActions + batch.decomposeActions + batch.coinifyActions <= 0) {
        return { batch: null, hours: null, reason: 'The gold on hand does not cover even one decompose fee.' };
    }
    return { batch, hours: lo, reason: '' };
}

/**
 * What is wrong with the loop as it is set up right now.
 *
 * @param {Object} state - From `readCharacterState`
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @returns {Array<{id: string, severity: 'warn'|'info', text: string}>} In the order they matter
 */
export function loopWarnings(state, loop) {
    const warnings = [];
    const coins = state?.coins || 0;
    const queueLength = state?.queueLength || 0;

    if (coins < LOW_GOLD_BUFFER) {
        const hourly = loop?.alchemyFeePerHour || 0;
        const runsFor = hourly > 0 ? ` — about ${Math.round(coins / hourly)}h of decompose fees at this rate` : '';
        warnings.push({
            id: 'gold',
            severity: 'warn',
            text:
                `Gold buffer is under ${formatWithSeparator(LOW_GOLD_BUFFER)}${runsFor}. ` +
                'Alchemy is paid for in gold; a loop that runs dry stops.',
        });
    }

    if (queueLength < LOOP_QUEUE_SLOTS) {
        warnings.push({
            id: 'queue',
            severity: 'warn',
            text:
                `The queue has ${queueLength} of the ${LOOP_QUEUE_SLOTS} actions the loop needs ` +
                '(decompose, coinify, forage). With fewer it stops partway round.',
        });
    }

    const offline = offlineWindow();
    warnings.push({
        id: 'offline',
        severity: 'info',
        text: offline.assumed
            ? `Queue enough for about ${offline.hours}h — the plan's assumed offline window. ` +
              'Your offline cap has not loaded yet, so this is the plan’s figure, not yours.'
            : `Queue enough for ${offline.hours}h, which is your offline window.`,
    });

    if (loop && loop.missing?.length === 0 && loop.bellPrice === null) {
        warnings.push({
            id: 'bellprice',
            severity: 'warn',
            text: 'No market price for a cowbell yet, so the bell figures cannot be quoted.',
        });
    }

    return warnings;
}
