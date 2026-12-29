/**
 * Alchemy Lookup — the figures behind the Best Items modal's Lookup tab.
 *
 * Type an item and see both ways alchemy meets it:
 * - GET IT: every source that yields it (the tooltip's "Instead of buying" sources, setups and
 *   prices, through `costSource`), scaled to an amount wanted: runs, time, what the other outputs
 *   are worth, and what that saves against buying.
 * - USE IT: each alchemy action on the item itself, per action and per hour, bought and sold at
 *   market and with the player's own choices (a held copy at its bid after tax, outputs kept,
 *   sold or ignored).
 *
 * Every output can be set to Keep (untaxed buy side), Sell (sell side after the character's tax),
 * Retransmute (what transmuting it again is worth, at this lookup's gold rate) or Ignore (a flagged 0)
 * for this lookup alone. An output with no choice yet (`auto`) takes whichever of Sell and Retransmute
 * pays more, unless the saved keep list (`isKeptForSelfUse`) marks it Keep. The modes are never written
 * back to the list.
 *
 * A route or action resting on sales nobody would pay near the asking price for (`alchemy-buyers.js`) ranks after
 * those with real buyers. No figure and no choice changes for it.
 *
 * Lives in the market bundle beside the instead-of-buying module whose caches it shares, and is
 * reached from the Best Items modal (actions bundle) through `Toolasha.Market.alchemyLookup`, so
 * the actions bundle imports only this default export.
 */

import { effectiveInventory } from '../../utils/inventory-reservations.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import selfUseWanted, { isKeptForSelfUse } from './self-use-wanted.js';
import { linesBacking, linesShortfall, saleBuyers, savingTier } from '../../utils/alchemy-buyers.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import {
    RETRANSMUTE_SETTING,
    canRetransmuteItem,
    retransmuteBookValue,
    runRateKey,
    warmBookTerms,
} from '../../utils/retransmute-value.js';
import { alchemyRunBasis, alchemyRunValue, bestSelfUseCandidate, outputPricing } from '../../utils/self-use-alchemy.js';
import {
    GOLD_RATE_SETTING,
    bonusDropsOf,
    bookPrice,
    costSource,
    itemAlchemyActions,
    itemCandidates,
    lookupMarketPricing,
    prepareLookup,
    sourceCandidates,
    sourcesOf,
    bonusSourcesOf,
    sourceSupply,
} from './alchemy-instead-of-buying.js';
import { boundHeldHour, boundOnCatalysts, catalystNote } from './alchemy-hour-bound.js';
import { buysFromProfitData } from '../../utils/alchemy-buys.js';

/** The what-if modes of one output, as the buttons offer them (an output with no choice yet is `auto`) */
export const MODES = ['keep', 'sell', 'ignore', 'retransmute'];

/**
 * The what-if of an All rows Retransmute press: retransmute where the row offers it, else the row's own start
 * (`retransmute-else:keep`, `retransmute-else:sell` or `retransmute-else:auto`).
 */
export const RETRANSMUTE_ELSE = 'retransmute-else:';

/** Most suggestions the item box offers */
const MAX_SUGGESTIONS = 12;

const COIN_HRID = '/items/coin';

/**
 * Merge an evaluation's per-action output lines into one row per item and role, scaled to a
 * number of actions. A duplicated table row, or an item that is both a base output and a bonus
 * drop, becomes one row; a row with any unpriced part keeps the priced part and is marked.
 * @param {Array<Object>} lines - From `alchemySourceUnitCost` / `alchemyRunValue`
 * @param {number} actions - How many actions to scale to
 * @returns {Array<{itemHrid: string, role: string, qty: number, value: number|null, unit: number|null,
 *   kept: boolean, ignored: boolean, unpriced: boolean, partial: boolean, bonus: boolean}>}
 */
export function mergeLines(lines, actions) {
    const merged = new Map();
    for (const line of lines || []) {
        const key = `${line.role}|${line.itemHrid}`;
        const entry = merged.get(key) || {
            itemHrid: line.itemHrid,
            role: line.role,
            qty: 0,
            value: 0,
            unit: line.unit ?? null,
            kept: Boolean(line.kept),
            ignored: Boolean(line.ignored),
            unpriced: false,
            partial: false,
            bonus: false,
            priced: false,
        };
        if (line.retransmuted) entry.retransmuted = true;
        if (line.sells) entry.sells = line.sells;
        if (line.retransmutable) entry.retransmutable = true;
        entry.qty += line.units * actions;
        if (line.value === null || line.value === undefined) {
            if (line.role === 'output') entry.unpriced = true;
        } else {
            entry.value += line.value * actions;
            entry.priced = true;
        }
        if (entry.unit === null && line.unit !== null && line.unit !== undefined) entry.unit = line.unit;
        entry.partial ||= Boolean(line.partial);
        entry.bonus ||= Boolean(line.bonus);
        merged.set(key, entry);
    }
    return [...merged.values()].map(({ priced, ...entry }) => ({
        ...entry,
        // Nothing priced at all is no value, never 0
        value: priced ? entry.value : null,
    }));
}

/**
 * The spend of a number of actions on one setup: input, coins, catalyst and tea.
 * @param {Object} result - The calculator setup
 * @param {number} actions
 * @param {number} inputPrice - One input unit
 * @returns {{input: number, coins: number, catalyst: number, tea: number}}
 */
export function spendBreakdown(result, actions, inputPrice) {
    const basis = alchemyRunBasis(result);
    if (!basis) return { input: 0, coins: 0, catalyst: 0, tea: 0 };
    const coinPerAction =
        Number(
            (Array.isArray(result.requirementCosts) ? result.requirementCosts : []).find(
                (cost) => cost?.itemHrid === COIN_HRID
            )?.costPerAction
        ) || 0;
    const perHour = (value) => ((Number(value) || 0) / basis.actionsPerHour) * actions;
    return {
        input: actions * basis.bulk * inputPrice,
        coins: actions * coinPerAction,
        catalyst: perHour(result.catalystCostPerHour),
        tea: perHour(result.totalTeaCostPerHour),
    };
}

/**
 * Whether the Retransmute figure is switched on (the Alchemy panel's setting, shared with the Lookup).
 * @returns {boolean}
 */
function retransmuteEnabled() {
    return Boolean(config.getSetting(RETRANSMUTE_SETTING));
}

/**
 * The output pricing of one lookup: each output's what-if mode turned into the keep test, the
 * ignore test and the retransmute figure {@link alchemySourceUnitCost} reads.
 *
 * Retransmute is worth T, what one more transmute of the output earns ({@link retransmuteBookValue}),
 * in the setup of the run the output came from and at THIS lookup's gold rate. It is offered only with
 * a gold rate above 0 and a book that has a real sell order and priceable terms; `auto` takes it when
 * T beats the after-tax sell value, a forced `retransmute` takes it even when it loses. USE IT gives an `auto` that
 * lowers the hourly figure back to Sell ({@link computeUseIt}).
 * @param {(hrid: string) => string} modeOf - 'keep', 'sell', 'ignore', 'retransmute' or 'auto'
 * @param {number} [goldPerHour=0] - The lookup's gold rate
 * @returns {{isWanted: Function, isIgnored: Function, retransmuteOf: Function}}
 */
function modePricing(modeOf, goldPerHour = 0) {
    const goldRate = Math.max(0, Number(goldPerHour) || 0);
    const pricing = {
        isWanted: (hrid) => {
            const mode = modeOf(hrid);
            return mode === 'keep' || mode === `${RETRANSMUTE_ELSE}keep`;
        },
        // `retransmute-else:ignore` is retransmuted where that is offered and ignored where it is not
        isIgnored: (hrid, result) => {
            const mode = modeOf(hrid);
            if (mode === 'ignore') return true;
            return mode === `${RETRANSMUTE_ELSE}ignore` && !pricing.retransmuteOf(hrid, result)?.chosen;
        },
        retransmuteOf: (hrid, result) => {
            // Off in settings: nothing is offered, `auto` never resolves to it and a stored choice is a sale
            if (!(goldRate > 0) || !retransmuteEnabled()) return null;
            const mode = modeOf(hrid);
            // Only a row that can use the figure solves for it here; the others take what the sliced warm-up
            // (`warmRetransmute`) already worked out, so no unsliced solve is ever done for a Sell or Keep row
            const usesIt = mode === 'auto' || mode === 'retransmute' || mode.startsWith(RETRANSMUTE_ELSE);
            const book = retransmuteBookValue(hrid, result, { goldRate, cachedOnly: !usesIt });
            if (!book) return null;
            const chosen =
                mode === 'retransmute' ||
                mode.startsWith(RETRANSMUTE_ELSE) ||
                (mode === 'auto' && book.retransmute > book.sell);
            return { value: book.retransmute, hours: book.hours, partial: book.partial, sells: book.sells, chosen };
        },
    };
    return pricing;
}

/**
 * Every source of one item, costed for an amount wanted.
 *
 * Each setup is costed as the tooltip costs it (`costSource`: cost per target unit plus its time at
 * the gold rate), and each source runs on the setup with the lowest total for `want` units once its
 * held copies and surplus are counted. Per source, for `want` units:
 *   runs        = want / target per action, rounded up to whole runs
 *   cost        = (target the whole runs make) × (cost per unit + time cost per unit) − held discount
 *   inputUnits  = copies of the source the runs use up, net of those a transmute returns
 *   inputBulk   = copies one run needs in hand (the recipe's requirement, before any return)
 *   inputPerRun = the net consumption for one whole run (a run is done whole: Repeat is a whole number)
 *   held        = copies of the source you hold, used first and charged at their bid after tax, for the
 *                 copies the runs use up net of those a transmute returns
 *                 (what selling them would pay) instead of the buy price; never free
 *   surplus     = what the whole runs make past `want`, at the target's sell price after tax (a floor when it has none)
 *   net saved   = want × target buy price + surplus − cost  (null without a real buy price for the target)
 * The other outputs are credited inside the cost per unit; `extrasValue` repeats that credit for show.
 *
 * @param {string} targetHrid
 * @param {Object} deps
 * @param {Array<{sourceHrid: string, actionType: string}>} deps.sources
 * @param {(hrid: string) => Object|null} deps.getItemDetails
 * @param {(hrid: string) => number|null} deps.askOf - Real buy price, null when unpriced or estimated
 * @param {(hrid: string) => number|null} deps.sellOf - Real sell price after tax, null when unpriced or estimated
 * @param {Function} [deps.containerValue]
 * @param {Function} [deps.sellContainerValue]
 * @param {(actionType: string, hrid: string) => Array<Object>} deps.candidatesOf
 * @param {(hrid: string) => string} deps.modeOf - Each output's what-if mode
 * @param {(hrid: string) => number} [deps.heldOf] - Copies held
 * @param {(hrid: string, unitsPerHour: number, held: number) => Object|null} [deps.supplyOf] - {@link sourceSupply};
 *   a row it holds back carries `supply`, and the rarely sold ones rank after the other routes that save
 * @param {number} deps.want
 * @param {number} [deps.goldPerHour=0]
 * @param {boolean} [deps.truncated=false] - The bonus sources were cut to the best few
 * @param {Object|null} [deps.buyers] - From `saleBuyers`; each row then says whether what it sells (side outputs and
 *   the surplus) has real buyers, `backed` and `buyersPay`, and a saving without them ranks after those with;
 *   `savedToBuyers` is the saving with all of it sold straight to the best buy offers
 * @returns {Object} `{targetAsk, want, buyCost, rows, unpricedSources, truncated}`
 */
export function computeGetIt(targetHrid, deps) {
    const { sources = [], askOf, sellOf, modeOf } = deps;
    const want = Math.max(0, Number(deps.want) || 0);
    const goldPerHour = Math.max(0, Number(deps.goldPerHour) || 0);
    const heldOf = typeof deps.heldOf === 'function' ? deps.heldOf : () => 0;
    const targetAsk = askOf(targetHrid);
    const buyCost = targetAsk === null || targetAsk === undefined ? null : targetAsk * want;
    const rows = [];
    let unpricedSources = 0;
    /**
     * One source on one costed setup, for the amount wanted, held copies counted.
     * @param {Object} source
     * @param {Object} costed - From `costSource`
     * @returns {Object} The row
     */
    const rowFor = (source, costed) => {
        const { pick, evaluation, inputPrice, timeCostPerUnit, effectiveCost } = costed;
        const basis = alchemyRunBasis(pick.result);
        // A run is whole: the item's bulk is consumed per action and Repeat is a whole number, so the runs, their
        // cost, their outputs and their time are all for whole runs, and the target made can exceed what is wanted
        const fractionalRuns = want / evaluation.targetPerAction;
        const runs = Number.isFinite(fractionalRuns) ? Math.max(0, Math.ceil(fractionalRuns - 1e-9)) : fractionalRuns;
        const made = Math.abs(runs - fractionalRuns) < 1e-9 ? want : runs * evaluation.targetPerAction;
        // Copies the runs use up: a transmute that returns its source gives some back, and the cost
        // per unit already credits each return at the buy price, so held copies replace only the net
        const returnedPerAction = (evaluation.lines || [])
            .filter((line) => line.role === 'self')
            .reduce((sum, line) => sum + line.units, 0);
        const inputPerRun = Math.max(0, (basis?.bulk ?? 1) - returnedPerAction);
        const inputUnits = runs * inputPerRun;
        const held = Math.max(0, Number(heldOf(source.sourceHrid)) || 0);
        const heldUsed = Math.min(held, inputUnits);
        const heldValue = sellOf(source.sourceHrid);
        // A held copy is worth what selling it pays; one with no real bid is charged at the buy price
        const heldDiscount =
            heldUsed > 0 && heldValue !== null && heldValue !== undefined && heldValue < inputPrice
                ? heldUsed * (inputPrice - heldValue)
                : 0;
        const totalCost = made * effectiveCost - heldDiscount;
        // One run can make far more than is wanted: the rest is still worth what it sells for
        const extra = made - want;
        const surplusPrice = extra > 1e-9 ? (sellOf(targetHrid) ?? null) : 0;
        const surplusValue = extra > 1e-9 ? extra * (surplusPrice ?? 0) : 0;
        const sales = [
            ...(evaluation.lines || [])
                .filter((line) => line.role !== 'target')
                .map((line) => ({ ...line, units: line.units * runs, value: (line.value ?? 0) * runs })),
            { itemHrid: targetHrid, role: 'target', units: want, value: buyCost },
            { itemHrid: targetHrid, units: extra, value: surplusValue },
        ];
        const netSaved = buyCost === null ? null : buyCost + surplusValue - totalCost;
        const shortfall = linesShortfall(sales, deps.buyers);
        return {
            ...linesBacking(sales, deps.buyers, runs * (basis?.bulk ?? 1)),
            savedToBuyers: netSaved === null || shortfall === null ? null : netSaved - shortfall,
            sourceHrid: source.sourceHrid,
            actionType: source.actionType,
            result: pick.result,
            inputPrice,
            costPerUnit: evaluation.costPerUnit,
            timeCostPerUnit,
            effectiveCost,
            savingPerUnit: targetAsk === null || targetAsk === undefined ? null : targetAsk - effectiveCost,
            runs,
            seconds: made * evaluation.secondsPerUnit,
            // The target the whole runs make (at least what is wanted); the cost above is for all of it
            made,
            successRate: evaluation.successRate,
            extrasValue: runs * evaluation.creditPerAction,
            held,
            inputUnits,
            inputPerRun,
            inputBulk: basis?.bulk ?? 1,
            heldUsed,
            heldDiscount,
            totalCost,
            surplusValue,
            netSaved,
            lines: mergeLines(evaluation.lines, runs),
            spend: spendBreakdown(pick.result, runs, inputPrice),
            partlyUnpriced: evaluation.partlyUnpriced || surplusPrice === null,
            unpriced: [...(evaluation.unpriced ?? []), ...(surplusPrice === null ? [targetHrid] : [])],
            ignored: evaluation.ignored ?? [],
        };
    };
    const netCost = (row) => row.totalCost - row.surplusValue;
    const costDeps = { ...deps, priceOf: askOf, ...modePricing(modeOf, goldPerHour), goldPerHour };
    for (const source of sources) {
        // Each setup is costed the tooltip's way (costSource), then the lookup picks by the total for the
        // amount wanted: held copies make a failed run cheaper, which can turn a catalyst from a saving
        // into a loss. The tooltip's own pick (no held copies, per unit) is left alone.
        const candidates = deps.candidatesOf(source.actionType, source.sourceHrid);
        let best = null;
        for (const candidate of Array.isArray(candidates) ? candidates : []) {
            const costed = costSource(targetHrid, source, { ...costDeps, candidatesOf: () => [candidate] });
            if (!costed) continue;
            const row = rowFor(source, costed);
            if (!Number.isFinite(row.totalCost)) continue;
            if (
                !best ||
                netCost(row) < netCost(best) ||
                (netCost(row) === netCost(best) && row.effectiveCost < best.effectiveCost)
            ) {
                best = row;
            }
        }
        if (!best) {
            if (askOf(source.sourceHrid) === null) unpricedSources += 1;
            continue;
        }
        // How fast the source can be had, as the tooltip marks it. Nothing to say where your copies cover the amount
        const perHour = (alchemyRunBasis(best.result)?.actionsPerHour ?? 0) * best.inputPerRun;
        const supply = best.held < best.inputUnits ? deps.supplyOf?.(best.sourceHrid, perHour, best.held) : null;
        rows.push(supply ? { ...best, supply } : best);
    }
    // A saving nobody would pay for comes after those with real buyers, a loss after both; within each, as on the
    // tooltip, a rarely sold source comes after the others
    const tier = (row) => savingTier(row, buyCost !== null);
    const rare = (row) => Number(Boolean(row.supply?.rare));
    rows.sort(
        (a, b) =>
            tier(a) - tier(b) ||
            rare(a) - rare(b) ||
            netCost(a) - netCost(b) ||
            a.sourceHrid.localeCompare(b.sourceHrid)
    );
    return { targetAsk: targetAsk ?? null, want, buyCost, rows, unpricedSources, truncated: Boolean(deps.truncated) };
}

/**
 * Pick one action's best setup for one objective.
 * @param {Array<Object>} candidates
 * @param {(result: Object) => Object|null} evaluate
 * @returns {{result: Object, evaluation: Object}|null}
 */
function bestRun(candidates, evaluate) {
    // A missing output price only lowers the net, so a partial figure is a lower bound and may win
    return bestSelfUseCandidate(candidates, evaluate, 'netPerHour', { rankPartial: true });
}

/**
 * Each alchemy action on the item itself, two ways:
 * - `market`: buy the item at its buy price, sell every output after tax (no what-ifs);
 * - `choices`: a held copy at its bid after tax (what selling it pays; the buy price when none is held
 *   or it has no bid), every output by its what-if mode. An hour charges only the copies your stock gives it (held,
 *   spread over a day) that way and the rest at the buy price, and is marked `buysCopies`.
 * Each way picks its own best setup. Per action and per hour of the clock, the time of retransmuting counted in the
 * hour; `belowGoldRate` when the choices figure earns less per hour than the gold rate. Retransmuting can beat selling
 * at the gold rate and still lower the hour where the action itself pays more, so the outputs on `auto` are all sold
 * when that earns more an hour.
 * Each figure says whether what it sells has real buyers (`backed`, `buyersPay`); actions without them come
 * after those with, and where any has none, those that lose come last.
 * With `supplyOf`, each figure carries `supply` when the item cannot be had as fast as an hour of the clock uses it, or
 * the market takes the outputs more slowly ({@link boundAlchemyHour}, as the item tooltip has it): a positive
 * `netPerHour` is cut to that pace, and is null for a rarely sold one. That cut comes before the choice above.
 * @param {string} itemHrid
 * @param {Object} deps - As {@link computeGetIt}, with `actions` (the item's alchemy actions)
 * @param {(hrid: string, unitsPerHour: number, held: number) => Object|null} [deps.supplyOf] - {@link sourceSupply}
 * @returns {{itemAsk: number|null, itemSell: number|null, held: number, actions: Array<Object>}}
 */
export function computeUseIt(itemHrid, deps) {
    const { askOf, sellOf, modeOf, getItemDetails, candidatesOf } = deps;
    const goldPerHour = Math.max(0, Number(deps.goldPerHour) || 0);
    const held = Math.max(0, Number(deps.heldOf?.(itemHrid)) || 0);
    const itemAsk = askOf(itemHrid);
    const itemSell = sellOf(itemHrid);
    const details = getItemDetails(itemHrid);
    const pricing = {
        priceOf: askOf,
        sellOf,
        containerValue: deps.containerValue,
        sellContainerValue: deps.sellContainerValue,
    };
    const ownBasis = held > 0 && itemSell !== null ? 'held' : itemAsk !== null ? 'bought' : null;
    const ownPrice = ownBasis === 'held' ? itemSell : itemAsk;
    const actions = [];
    for (const actionType of deps.actions || []) {
        const candidates = candidatesOf(actionType, itemHrid);
        const run = (inputPrice, extra) => (result) =>
            alchemyRunValue(result, details, { ...pricing, ...extra, actionType, inputPrice, goldPerHour });
        const marketRun = run(itemAsk, { isWanted: () => false, isIgnored: () => false });
        const market = itemAsk === null ? null : bestRun(candidates, marketRun);
        // The returned copy of the item itself is a choice of its own: Keep (its input price) until pressed
        const selfOutput =
            typeof deps.selfModeOf === 'function'
                ? (hrid, result, input) => {
                      const mode = deps.selfModeOf(hrid) || 'keep';
                      const picked = modePricing(() => mode, goldPerHour);
                      return outputPricing(hrid, {
                          priceOf: () => input,
                          sellOf,
                          isWanted: picked.isWanted,
                          isIgnored: picked.isIgnored,
                          retransmuteOf: picked.retransmuteOf,
                          result,
                      });
                  }
                : undefined;
        // A positive hourly figure is only as fast as the item can be had (bought, or from `stock` held) and as the
        // market takes what it makes. The copies are those an hour of the clock uses, so time spent retransmuting (which
        // uses none) needs fewer. Only a returned copy that is kept goes back in: one sold, ignored or retransmuted has
        // to be replaced
        const paced = (result, evaluation, stock, atHeld = false) => {
            const returned = evaluation.lines
                .filter((line) => line.role === 'self' && line.kept !== false)
                .reduce((sum, line) => sum + line.units, 0);
            const rate = evaluation.clockActionsPerHour;
            const traded = deps.supplyOf ? tradedByChoices(result, evaluation, rate) : {};
            const bound = boundHeldHour({
                full: evaluation.netPerHour,
                itemHrid,
                used: rate * Math.max(0, evaluation.bulk - returned),
                held: stock,
                // What a copy bought costs over one of yours
                premium: atHeld && itemAsk !== null ? itemAsk - itemSell : 0,
                ...traded,
                supplyOf: deps.supplyOf ?? null,
            });
            return {
                netPerHour: bound.perHour,
                ...(traded.sells ? { soldItems: traded.sells.map((sold) => sold.itemHrid) } : {}),
                ...(bound.supply ? { supply: bound.supply } : {}),
                ...(bound.buysCopies ? { buysCopies: true } : {}),
            };
        };
        // What an hour of one setup sells, and has to buy besides the item itself, under the choices made. An output
        // that is retransmuted sells what its copies end up as, and uses up what those attempts do
        const tradedByChoices = (result, evaluation, rate) => {
            const sells = new Map();
            const sell = (hrid, units, coins) => {
                const entry = sells.get(hrid) ?? { itemHrid: hrid, unitsPerHour: 0, revenuePerHour: 0 };
                entry.unitsPerHour += units;
                entry.revenuePerHour += coins;
                sells.set(hrid, entry);
            };
            const extras = new Map();
            for (const line of mergeLines(evaluation.lines, rate)) {
                if (line.retransmuted) {
                    const book = retransmuteBookValue(line.itemHrid, result, { goldRate: goldPerHour });
                    for (const sold of book?.sells ?? []) {
                        const units = line.qty * sold.unitsPerHour;
                        sell(sold.itemHrid, units, units * (sold.sellValue ?? 0));
                    }
                    for (const extra of book?.extraCatalysts ?? []) {
                        // One catalyst can be listed twice: the copy's own attempt and the later ones
                        extras.set(extra.itemHrid, (extras.get(extra.itemHrid) ?? 0) + line.qty * extra.units);
                    }
                } else if (line.role === 'output' && !line.kept && !line.ignored) {
                    sell(line.itemHrid, line.qty, line.value ?? 0);
                }
            }
            // The first attempts' share of the clock hour; drinks run by the clock
            const extraHours = rate > 0 ? evaluation.actionsPerHour / rate - 1 : 0;
            const buys = buysFromProfitData(result, { extraHours }).filter((bought) => bought.itemHrid !== itemHrid);
            for (const [hrid, units] of extras) {
                const bought = buys.find((entry) => entry.itemHrid === hrid);
                if (bought) bought.unitsPerHour += units;
                else buys.push({ itemHrid: hrid, unitsPerHour: units, held: effectiveInventory(hrid, 0) });
            }
            // A returned copy the player sells is sold too. Read before merging: a run with no choice for it has no
            // `kept` at all (it goes back in), which a merged line reads as false. A retransmuted one is counted above
            for (const line of evaluation.lines) {
                if (line.role !== 'self' || line.kept !== false || line.ignored || line.retransmuted) continue;
                sell(line.itemHrid, line.units * rate, (line.value ?? 0) * rate);
            }
            return { sells: [...sells.values()], buys };
        };
        // Where the market cannot supply the catalyst, the run on another one (or none) that earns more is the one
        const onCatalysts = (evaluate, pick, stock, atHeld) => {
            if (!pick) return null;
            const catalystOf = (one) => one.result.winningCatalystHrid || null;
            const best = boundOnCatalysts({
                actionType,
                first: pick,
                catalystOf,
                on: (catalystHrid) =>
                    bestRun(
                        candidates.filter((r) => (r.winningCatalystHrid || null) === catalystHrid),
                        evaluate
                    ),
                boundOf: (one) => {
                    const figure = paced(one.result, one.evaluation, stock, atHeld);
                    return { perHour: figure.netPerHour, supply: figure.supply ?? null, figure };
                },
            });
            const catalyst = best.instead ? catalystNote(catalystOf(best.pick), best.instead) : null;
            return {
                ...best.pick,
                figure: { ...best.bound.figure, ...(catalyst ? { catalystNote: catalyst } : {}) },
            };
        };
        const atHeld = ownBasis === 'held';
        const chosenBy = (modes) => {
            const evaluate = run(ownPrice, { ...modePricing(modes, goldPerHour), selfOutput });
            return onCatalysts(evaluate, bestRun(candidates, evaluate), held, atHeld);
        };
        const backingOf = ({ evaluation }) => linesBacking(evaluation.lines, deps.buyers, evaluation.bulk);
        let choices = ownBasis === null ? null : chosenBy(modeOf);
        if (choices?.evaluation.lines.some((line) => line.retransmuted && modeOf(line.itemHrid) === 'auto')) {
            const sold = chosenBy((hrid) => (modeOf(hrid) === 'auto' ? 'sell' : modeOf(hrid)));
            // Compared as shown, after the supply cut: where the item runs short the hour has room to retransmute in.
            // A rarely sold item has no hourly figure to compare, so its outputs stay on what is worth more each
            const soldPerHour = sold ? sold.figure.netPerHour : null;
            const againPerHour = choices.figure.netPerHour;
            if (soldPerHour !== null && againPerHour !== null && soldPerHour >= againPerHour) choices = sold;
        }
        const shape = (pick, inputPrice) =>
            pick
                ? {
                      result: pick.result,
                      inputPrice,
                      netPerAction: pick.evaluation.netPerAction,
                      ...pick.figure,
                      ...backingOf(pick),
                      actionsPerHour: pick.evaluation.actionsPerHour,
                      successRate: pick.evaluation.successRate,
                      bulk: pick.evaluation.bulk,
                      partlyUnpriced: pick.evaluation.partlyUnpriced,
                      unpriced: pick.evaluation.unpriced,
                      kept: pick.evaluation.kept,
                      ignored: pick.evaluation.ignored,
                      lines: mergeLines(pick.evaluation.lines, 1),
                      spend: spendBreakdown(pick.result, 1, inputPrice),
                  }
                : null;
        const mine = shape(choices, ownPrice);
        const bought = market ? onCatalysts(marketRun, market, held, false) : null;
        actions.push({
            actionType,
            // Every copy bought at the buy price; stock you hold still adds to what can be had, as on the tooltip
            market: shape(bought, itemAsk),
            choices: mine,
            ownBasis,
            belowGoldRate: Boolean(
                mine && goldPerHour > 0 && mine.netPerHour !== null && mine.netPerHour < goldPerHour
            ),
        });
    }
    const figureOf = ({ choices, market }) => choices ?? market;
    const unbacked = (action) => figureOf(action)?.backed === false;
    // A loss with buyers is no better than a profit without them
    const loses = (action) => (figureOf(action)?.netPerHour ?? figureOf(action)?.netPerAction ?? 0) < 0;
    const place = (action) => (loses(action) ? 2 : Number(unbacked(action)));
    if (actions.some(unbacked)) actions.sort((a, b) => place(a) - place(b));
    return { itemAsk, itemSell, held, ownBasis, actions };
}

// ---- Live wiring ----

let nameIndex = null;
let nameIndexOf = null;

/**
 * Every item's English name, lowercased, from the client's item details. Built once per item map.
 * @returns {Array<{hrid: string, name: string, lower: string}>}
 */
function names() {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    if (!itemDetailMap) return [];
    if (nameIndex === null || nameIndexOf !== itemDetailMap) {
        nameIndex = Object.entries(itemDetailMap)
            .filter(([hrid, details]) => details?.name && hrid !== COIN_HRID)
            .map(([hrid, details]) => ({ hrid, name: details.name, lower: details.name.toLowerCase() }))
            .sort((a, b) => a.name.localeCompare(b.name));
        nameIndexOf = itemDetailMap;
    }
    return nameIndex;
}

/**
 * Whether alchemy has anything to say about an item: it has a source or an action of its own.
 * @param {string} hrid
 * @returns {boolean}
 */
function alchemyRelevant(hrid) {
    return sourcesOf(hrid).length > 0 || bonusSourcesOf(hrid).length > 0 || itemAlchemyActions(hrid).length > 0;
}

/**
 * Item names matching what was typed, names starting with it first. English names only.
 * @param {string} query
 * @param {number} [limit]
 * @returns {Array<{hrid: string, name: string}>}
 */
function searchItems(query, limit = MAX_SUGGESTIONS) {
    const q = String(query || '')
        .trim()
        .toLowerCase();
    if (!q) return [];
    const starts = [];
    const contains = [];
    for (const entry of names()) {
        if (!entry.lower.includes(q) || !alchemyRelevant(entry.hrid)) continue;
        (entry.lower.startsWith(q) ? starts : contains).push({ hrid: entry.hrid, name: entry.name });
        if (starts.length >= limit) break;
    }
    return [...starts, ...contains].slice(0, limit);
}

/**
 * The item a typed name (or an hrid) means: an exact name, case aside.
 * @param {string} text
 * @returns {string|null} The hrid, null when no item has that name
 */
function resolveItem(text) {
    const value = String(text || '').trim();
    if (!value) return null;
    if (value.startsWith('/items/') && dataManager.getItemDetails(value)) return value;
    const lower = value.toLowerCase();
    return names().find((entry) => entry.lower === lower)?.hrid ?? null;
}

/**
 * Where an output's what-if starts: what the saved keep list says.
 * @param {string} hrid
 * @returns {'keep'|'sell'}
 */
function initialModeOf(hrid) {
    try {
        return isKeptForSelfUse(hrid) ? 'keep' : 'sell';
    } catch (error) {
        console.error('[AlchemyLookup] Reading the keep list failed:', error);
        return 'sell';
    }
}

/**
 * Where an output starts in the Lookup panel: a saved Ignore, or Retransmute where the item can be transmuted,
 * first; else Keep only when the player explicitly marked it to keep; a marked
 * output in `sell` meaning starts on Sell; an unmarked one starts on `auto` (the better of Sell and Retransmute,
 * Sell where nothing can be retransmuted). `initialModeOf` and `isKeptForSelfUse` stay as they are for every other
 * reader: in `sell` meaning they call every unmarked output kept.
 * @param {string} hrid
 * @returns {'keep'|'sell'|'auto'|'ignore'|'retransmute'}
 */
function startModeOf(hrid) {
    try {
        // A saved Retransmute / Ignore choice (the Keep list tab) comes first. Retransmute only where the item can
        // be transmuted; elsewhere the entry reads as no choice and the mark decides
        const saved = selfUseWanted.getChoice?.(hrid) ?? null;
        if (saved === 'ignore') return 'ignore';
        if (saved === 'retransmute' && canRetransmuteItem(hrid)) return 'retransmute';
        if (!selfUseWanted.isMarked(hrid)) return 'auto';
        return isKeptForSelfUse(hrid) ? 'keep' : 'sell';
    } catch (error) {
        console.error('[AlchemyLookup] Reading the keep list failed:', error);
        return 'auto';
    }
}

/**
 * The gold rate the tooltip lines charge alchemy time at.
 * @returns {number}
 */
function defaultGoldRate() {
    return Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);
}

/**
 * Work out the per-attempt terms of every book a lookup's outputs can reach, in slices that yield to the page, so the
 * figures that follow (`computeGetIt`, `computeUseIt`) only do arithmetic and a first lookup never holds the page.
 * Each setup (catalyst and tea) of each source and action is warmed once, over the union of its outputs.
 * @param {string} itemHrid
 * @param {{sources: Array<{sourceHrid: string, actionType: string}>}} prepared
 * @param {number} goldPerHour
 * @param {() => boolean} isCurrent
 * @param {Object} [timing] - `{yieldFn, sliceMs}`, for a test
 * @returns {Promise<boolean>} False when a newer lookup took over
 */
export async function warmRetransmute(itemHrid, prepared, goldPerHour, isCurrent, timing = {}) {
    const yieldFn = timing.yieldFn ?? (() => new Promise((resolve) => setTimeout(resolve, 0)));
    const outputsOf = (hrid) => {
        const details = dataManager.getItemDetails(hrid);
        const alchemy = details?.alchemyDetail;
        return [
            // Alchemy Essence can be transmuted too, and every action rolls it
            ...bonusDropsOf(details).map((drop) => drop.itemHrid),
            ...(alchemy?.transmuteDropTable ?? []).map((drop) => drop?.itemHrid),
            ...(alchemy?.decomposeItems ?? []).map((output) => output?.itemHrid),
        ].filter(Boolean);
    };
    const groups = new Map();
    const add = (sourceHrid, candidates) => {
        for (const result of Array.isArray(candidates) ? candidates : []) {
            const key = JSON.stringify([
                result?.winningCatalystHrid ?? null,
                Boolean(result?.winningTeaUsed),
                (result?.consumableCosts ?? []).map((cost) => cost?.itemHrid),
                runRateKey(result),
            ]);
            if (!groups.has(key)) groups.set(key, { result, hrids: new Set() });
            for (const hrid of outputsOf(sourceHrid)) groups.get(key).hrids.add(hrid);
        }
    };
    for (const source of prepared.sources ?? [])
        add(source.sourceHrid, sourceCandidates(source.actionType, source.sourceHrid));
    for (const actionType of itemAlchemyActions(itemHrid)) add(itemHrid, itemCandidates(actionType, itemHrid));
    // One slice clock across the groups: each group alone stays under a slice, but many in a row would not
    const sliceMs = timing.sliceMs ?? 8;
    let sliceStart = Date.now();
    const yieldTracked = async () => {
        await yieldFn();
        sliceStart = Date.now();
    };
    for (const { result, hrids } of groups.values()) {
        if (!isCurrent()) return false;
        if (Date.now() - sliceStart >= sliceMs) {
            await yieldTracked();
            if (!isCurrent()) return false;
        }
        const done = await warmBookTerms([...hrids], result, {
            goldRate: goldPerHour,
            isCurrent,
            ...timing,
            yieldFn: yieldTracked,
        });
        if (!done) return false;
    }
    // The sums that follow run in a task of their own
    await yieldFn();
    return isCurrent();
}

/**
 * Look one item up: GET IT and USE IT, with the calculator runs done in slices first.
 * @param {string} itemHrid
 * @param {Object} options
 * @param {number} options.want
 * @param {number|null} [options.goldPerHour] - Null for the gold-rate setting
 * @param {(hrid: string) => string} options.modeOf - Each output's what-if mode
 * @param {(hrid: string) => string|null} [options.selfModeOf] - The player's pick for the returned copy of the item
 *   itself in USE IT (null: Keep, its input price)
 * @param {(hrid: string) => number} [options.heldOf] - Copies held
 * @param {() => boolean} [options.isCurrent] - False once the caller moved on
 * @returns {Promise<Object|null>} `{status, itemHrid, getIt, useIt, sourceCount, goldPerHour}`; null when
 *   cancelled. `status` is `notLoaded`, `unknown` or `ok`
 */
async function lookup(itemHrid, options = {}) {
    const isCurrent = options.isCurrent ?? (() => true);
    if (!dataManager.getInitClientData?.()?.itemDetailMap || !dataManager.getCurrentCharacterId?.()) {
        return { status: 'notLoaded', itemHrid };
    }
    if (!itemHrid || !dataManager.getItemDetails(itemHrid)) return { status: 'unknown', itemHrid };
    // The what-ifs start from the saved keep list, read from its cache: load it for this character
    // first, or every mark would read as absent (and, under the "sell" meaning, every output as kept)
    const owner = dataManager.getCurrentCharacterId();
    try {
        await selfUseWanted.load();
        await selfUseWanted.loadChoices?.();
    } catch (error) {
        console.error('[AlchemyLookup] Loading the keep list failed:', error);
    }
    if (!isCurrent() || owner !== dataManager.getCurrentCharacterId?.()) return null;
    const prepared = await prepareLookup(itemHrid, { isCurrent });
    if (!prepared || !isCurrent()) return null;
    const goldPerHour =
        options.goldPerHour === null || options.goldPerHour === undefined ? defaultGoldRate() : options.goldPerHour;
    // The costly part of every retransmute figure, done in slices before the sums that read it
    if (
        retransmuteEnabled() &&
        goldPerHour > 0 &&
        !(await warmRetransmute(itemHrid, prepared, goldPerHour, isCurrent))
    ) {
        return null;
    }
    const { askOf, sellOf, containerValue, sellContainerValue } = lookupMarketPricing();
    const base = {
        getItemDetails: (hrid) => dataManager.getItemDetails(hrid),
        askOf,
        sellOf,
        containerValue,
        sellContainerValue,
        modeOf: options.modeOf ?? initialModeOf,
        selfModeOf: options.selfModeOf,
        heldOf: options.heldOf,
        goldPerHour,
        buyers: saleBuyers(),
    };
    const getIt = computeGetIt(itemHrid, {
        ...base,
        sources: prepared.sources,
        truncated: prepared.truncated,
        candidatesOf: sourceCandidates,
        want: options.want,
        supplyOf: sourceSupply,
    });
    const useIt = computeUseIt(itemHrid, {
        ...base,
        actions: itemAlchemyActions(itemHrid),
        candidatesOf: itemCandidates,
        supplyOf: sourceSupply,
    });
    return {
        status: 'ok',
        itemHrid,
        getIt,
        useIt,
        sourceCount: prepared.sources.length,
        bonusSourceCount: prepared.bonusSourceCount,
        goldPerHour,
        retransmuteEnabled: retransmuteEnabled(),
    };
}

/**
 * Every item an alchemy action can produce, for the Keep list tab: what makes it and its real
 * prices under the player's profit pricing (null when unpriced or only estimated, never 0).
 * @returns {Array<{hrid: string, name: string, transmuteSources: number, decomposeSources: number,
 *   bonusDrop: boolean, buy: number|null, sell: number|null}>|null} Null before game data is loaded
 */
function keepListRows() {
    if (!dataManager.getInitClientData?.()?.itemDetailMap) return null;
    const rows = [];
    for (const entry of names()) {
        if (!selfUseWanted.isAlchemyOutput(entry.hrid)) continue;
        const sources = sourcesOf(entry.hrid);
        const transmuteSources = sources.filter((source) => source.actionType === 'transmute').length;
        const decomposeSources = sources.filter((source) => source.actionType === 'decompose').length;
        const bid = bookPrice(entry.hrid, 'sell');
        rows.push({
            hrid: entry.hrid,
            name: entry.name,
            transmuteSources,
            decomposeSources,
            // Alchemy Essence and the Artisan's Crates drop from every action, listed in no table
            bonusDrop: transmuteSources + decomposeSources === 0,
            buy: bookPrice(entry.hrid, 'buy'),
            sell: bid === null ? null : calculatePriceAfterTax(bid),
        });
    }
    return rows;
}

const alchemyLookup = {
    MODES,
    RETRANSMUTE_ELSE,
    searchItems,
    resolveItem,
    initialModeOf,
    startModeOf,
    defaultGoldRate,
    lookup,
    bookPrice,
    keepListRows,
    canRetransmuteItem,
};

export default alchemyLookup;
