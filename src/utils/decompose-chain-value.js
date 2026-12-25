/**
 * The value of an item's whole decompose chain, bought and sold the way the player's
 * Buy/Sell pricing dropdowns say.
 *
 * Shared by the marketplace sort's chain mode and the Alchemy panel's Best Items
 * tab, so the two rank the same way off the same arithmetic. The chain walk is
 * `selfUseDecomposeChain`'s (the item tooltip's chain line runs it too); this
 * supplies the seller's prices instead of the tooltip's keep-it prices. Under the
 * active `profitCalc_pricingMode` (and the patient +1 tick settings) the top item
 * costs its real order on the mode's buy side (the ask for an instant buy, the bid
 * for a patient one) and every terminal output is worth its real order on the mode's
 * sell side (the bid for an instant sale, the ask for a patient one) after market
 * tax. Each step is the calculator's own decompose result under that mode, so a step
 * with no market data leaves the chain partly unpriced and the item without a figure.
 * A price that is only a value-map estimate is never one of those orders. A bonus
 * crate is the exception: its contents are priced like the tooltip prices them (Coin,
 * tokens, Cowbells, nested crates), but every non-Coin figure rests on a real order on
 * the mode's sell side (tokens and Cowbells through their conversion's orders), and a
 * crate with some contents still unpriced counts at its priced part, flagged `partial`
 * on the result, instead of sinking the chain.
 *
 * The mode ranks by gold per hour of the whole chain, (Σ net) / (Σ seconds), so a
 * step's best setup depends on the chain around it: a setup that is best per hour on
 * its own can lose in a chain that already earns little per second. Every step's
 * catalyst/tea setup is therefore chosen jointly, by {@link maximizeChainRatio}.
 *
 * Candidate setups, their per-step terms and intermediate steps are memoised per
 * price snapshot in module-level caches; whoever knows the prices or the character's
 * setup moved calls {@link clearDecomposeChainCaches}. The caches also drop themselves
 * when the pricing mode or either patient tick setting differs from the one they were
 * filled under, so a figure never outlives the dropdowns that priced it.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import { alchemyProfitCalculator, expectedValueCalculator } from './bundle-bridge.js';
import { getItemPriceInfo, getModeBookSellPrice, getPricingMode, isPriceEstimated } from './market-data.js';
import { isPatientTickOn } from './patient-tick.js';
import { calculatePriceAfterTax, calculateValueAfterTax } from './profit-helpers.js';
import { getCustomPriceVersion } from '../features/settings/custom-price-overrides.js';
import {
    DUNGEON_TOKEN_HRIDS,
    MODE_BOOK_SELL,
    calculateDungeonTokenValue,
    calculateLabyrinthTokenValueDetail,
} from './token-valuation.js';
import { COWBELL_BAG_TAX } from './profit-constants.js';
import {
    CHAIN_MAX_DEPTH,
    bestSelfUseCandidate,
    decomposeStepTerms,
    selfUseDecompose,
    selfUseDecomposeChain,
    untaxedContainerValue,
} from './self-use-alchemy.js';

/** The setting that picks the chain's buy and sell sides (also read by `getPricingMode`) */
const PRICING_MODE_SETTING = 'profitCalc_pricingMode';

/**
 * What the caches below were filled under: the pricing mode, both patient ticks, the custom-price map and the
 * expected-value calculator's generation and completion count. The chain follows the player's dropdowns, so a
 * figure priced under one set is wrong under another. Nested crate values come from the calculator's container
 * cache, which it clears when a price or setting moves (generation bump) and refills a moment later (completion
 * bump); a chain priced while it was empty must not outlive the refill, so both counters are keyed.
 * @returns {string}
 */
export function pricingSignature() {
    const calculator = expectedValueCalculator();
    const generation = `${calculator?.generation ?? 0}.${calculator?.completions ?? 0}`;
    return `${config.getSettingValue(PRICING_MODE_SETTING, '')}|${isPatientTickOn('buy')}|${isPatientTickOn('sell')}|${getCustomPriceVersion()}|${generation}`;
}

/** The pricing signature the caches hold figures for; null until the first chain is worked out */
let cacheSignature = null;

/**
 * The sides of the book the chain trades on under the player's pricing settings, for text that explains a figure.
 * @returns {{buy: string, sell: string, instantBuy: boolean, instantSell: boolean}} `buy` and `sell` read like
 *   'ask', 'bid' or 'bid +1 tick'; the instant flags are true for the ask in / bid out sides
 */
export function describeChainPricing() {
    const buyBasis = getPricingMode('profit', 'buy');
    const sellBasis = getPricingMode('profit', 'sell');
    const buyTick = buyBasis === 'bid' && isPatientTickOn('buy');
    const sellTick = sellBasis === 'ask' && isPatientTickOn('sell');
    return {
        buy: `${buyBasis}${buyTick ? ' +1 tick' : ''}`,
        sell: `${sellBasis}${sellTick ? ' \u22121 tick' : ''}`,
        instantBuy: buyBasis === 'ask',
        instantSell: sellBasis === 'bid',
    };
}

/**
 * Decompose calculator results per piece of gear: a chain reaches the same
 * intermediate gear from many items, so each is priced once per snapshot.
 */
const decomposeStepCache = new Map();
const decomposeCandidateCache = new Map();
/** Per-unit step terms of every priced candidate setup, per piece of gear */
const decomposeTermsCache = new Map();
/** Longest line of decomposable gear below each piece (Infinity on a cycle) */
const decomposeHeightCache = new Map();

/** Iteration cap for {@link maximizeChainRatio}; real chains settle in two to four */
export const MAX_RATIO_ITERATIONS = 32;

/**
 * Forget every memoised step and candidate setup.
 * @returns {void}
 */
export function clearDecomposeChainCaches() {
    cacheSignature = null;
    decomposeStepCache.clear();
    decomposeCandidateCache.clear();
    decomposeTermsCache.clear();
    decomposeHeightCache.clear();
}

/**
 * Pick one setup per piece of gear to maximize a chain's (Σ net − rootCost) / (Σ seconds).
 *
 * Dinkelbach's iteration: for a guess λ, every step maximizes net − λ·seconds of its own
 * sub-tree, which separates bottom-up because a child's sub-tree enters its parent
 * linearly (weighted by the parent setup's expected units of it). The picked chain's
 * ratio becomes the next λ; the ratio rises every round and stops once a round cannot
 * beat it, which is the exact optimum over every combination of setups. Step terms
 * come from `termsOf` and are not recomputed between rounds.
 *
 * @param {string} rootHrid
 * @param {Object} opts
 * @param {(hrid: string) => Array<{result: *, net: number, seconds: number,
 *   children: Array<{hrid: string, multiplier: number}>}>|null} opts.termsOf - Priced setups of a step,
 *   per unit arriving ({@link decomposeStepTerms}); the gear tree must be acyclic
 * @param {number} opts.rootCost - Paid once per root unit (its ask)
 * @param {number} [opts.maxIterations=MAX_RATIO_ITERATIONS]
 * @returns {{selection: Map<string, *>, net: number, seconds: number, ratio: number, iterations: number,
 *   converged: boolean}|null} `selection` maps each step to its picked `result`; `ratio` is per second.
 *   Null when the chain cannot be priced under any combination of setups.
 */
export function maximizeChainRatio(rootHrid, { termsOf, rootCost, maxIterations = MAX_RATIO_ITERATIONS }) {
    // Best setup per step for one λ, bottom-up; a step's score is its sub-tree's net − λ·seconds
    const pickAll = (lambda) => {
        const picks = new Map();
        const score = (hrid) => {
            if (picks.has(hrid)) return picks.get(hrid)?.score ?? null;
            picks.set(hrid, null); // a cycle back here reads as unsolvable
            let best = null;
            for (const option of termsOf(hrid) ?? []) {
                let value = option.net - lambda * option.seconds;
                for (const child of option.children) {
                    const sub = score(child.hrid);
                    if (sub === null) {
                        value = NaN;
                        break;
                    }
                    value += child.multiplier * sub;
                }
                if (Number.isFinite(value) && (!best || value > best.score)) best = { score: value, option };
            }
            picks.set(hrid, best);
            return best?.score ?? null;
        };
        return score(rootHrid) === null ? null : picks;
    };
    // The picked chain's net and seconds per root unit
    const totalsOf = (picks) => {
        const totals = new Map();
        const total = (hrid) => {
            if (totals.has(hrid)) return totals.get(hrid);
            const { option } = picks.get(hrid);
            let net = option.net;
            let seconds = option.seconds;
            for (const child of option.children) {
                const sub = total(child.hrid);
                net += child.multiplier * sub.net;
                seconds += child.multiplier * sub.seconds;
            }
            const entry = { net, seconds };
            totals.set(hrid, entry);
            return entry;
        };
        return total(rootHrid);
    };

    let best = null;
    let lambda = 0;
    for (let iteration = 1; iteration <= maxIterations; iteration++) {
        const picks = pickAll(lambda);
        if (!picks) return null;
        const { net, seconds } = totalsOf(picks);
        const ratio = (net - rootCost) / seconds;
        const converged = best !== null && ratio <= best.ratio + 1e-12 * Math.max(1, Math.abs(best.ratio));
        if (best === null || ratio > best.ratio) {
            const selection = new Map();
            for (const [hrid, pick] of picks) if (pick) selection.set(hrid, pick.option.result);
            best = { selection, net: net - rootCost, seconds, ratio, iterations: iteration, converged: false };
        }
        best.iterations = iteration;
        if (converged) {
            best.converged = true;
            return best;
        }
        lambda = ratio;
    }
    return best;
}

/**
 * The raw order-book price an item sells at under the active pricing mode (the bid for an instant sale, the ask
 * one tick better when patient): no custom override, no value-map estimate, no Iron Cow figure.
 * @param {string} hrid - Item HRID
 * @returns {number|null}
 */
function bookSellOf(hrid) {
    return getModeBookSellPrice(hrid);
}

/**
 * Whether an item is a container with an opening drop table (valued by its contents, not a bid).
 * @param {string} hrid
 * @returns {boolean}
 */
function isContainer(hrid) {
    const table = dataManager.getInitClientData?.()?.openableLootDropMap?.[hrid];
    return Array.isArray(table) && table.length > 0;
}

/** Sell-side resolver sources that are not a market price: Coin, dungeon tokens, nested crates */
const NON_MARKET_SOURCES = new Set(['coin', 'dungeonToken', 'expectedValue']);

const COWBELL_HRID = '/items/cowbell';
const COWBELL_BAG_HRID = '/items/bag_of_10_cowbells';
const LABYRINTH_TOKEN_HRID = '/items/labyrinth_token';

/**
 * The whole decompose chain of an item, bought and sold on the sides the player's pricing mode trades on
 * (after market tax on every sale).
 *
 * @param {string} itemHrid - Item HRID
 * @returns {Object|null} The chain result, plus `topStep`, the item's own chosen setup (`netPerHour` is null when any step is unpriced), or null when the item cannot be decomposed
 */
export function decomposeChain(itemHrid) {
    let chain = null;
    try {
        // The memoised steps were priced under the dropdowns as they were then
        const signature = pricingSignature();
        if (signature !== cacheSignature) {
            clearDecomposeChainCaches();
            cacheSignature = signature;
        }
        (() => {
            // Sell value of an output: its real order on the mode's sell side after market tax. An
            // estimate from the official value map is no order anyone can sell into,
            // so it leaves the chain unpriced rather than ranking on a guess.
            // An output with no real order on that side is worth zero here, not a reason to drop the whole item:
            // the chain still gets a figure, flagged a lower bound below. A crate is the exception,
            // since it has no bid of its own and is valued by its contents.
            const priceOf = (hrid) => {
                const info = getItemPriceInfo(hrid, { context: 'profit', side: 'sell' });
                if (info.price === null || info.price === undefined || info.estimated) {
                    return isContainer(hrid) ? null : 0;
                }
                return calculatePriceAfterTax(info.price);
            };
            const noRealBid = (hrid) => {
                // Coins are worth their face and are never listed, so an empty book says nothing about them
                if (hrid === '/items/coin' || isContainer(hrid)) return false;
                const info = getItemPriceInfo(hrid, { context: 'profit', side: 'sell' });
                return info.price === null || info.price === undefined || Boolean(info.estimated);
            };
            // A crate's contents are sold the way the item tooltip sells them: Coin at face
            // value, Cowbells, dungeon tokens and nested crates through the sell-side resolver
            // (taxed where it says so), a shop-only content as its conversion after tax, and
            // anything else at its real order on the mode's sell side. Only the crate's contents get this latitude; the top
            // item's buy price and the base outputs stay on the strict real-price rule.
            const contentPriceOf = (hrid) => {
                // A token's shop conversion is priced off real orders on the mode's sell side
                if (DUNGEON_TOKEN_HRIDS.has(hrid)) {
                    // Its worth is the shop reward sold on that side, so the sale pays market tax
                    const tokenValue = calculateDungeonTokenValue(hrid, PRICING_MODE_SETTING, MODE_BOOK_SELL);
                    return tokenValue === null ? null : calculateValueAfterTax(tokenValue);
                }
                if (hrid === LABYRINTH_TOKEN_HRID) {
                    // Its worth is the best shop reward sold on the mode's sell side; a custom or estimated
                    // reward price is no order, so the token is then unpriced
                    const value = calculateLabyrinthTokenValueDetail(PRICING_MODE_SETTING, MODE_BOOK_SELL)?.value;
                    return value > 0 ? calculateValueAfterTax(value) : null;
                }
                const resolved = expectedValueCalculator()?.resolveSellSideValue?.(hrid);
                if (hrid === COWBELL_HRID) {
                    // Not counting Cowbells values them at zero. Otherwise the Cowbell Bag's raw order on the
                    // mode's sell side decides, whatever the resolver made of a custom price or estimate
                    if (!config.getSetting('expectedValue_includeCowbells')) return 0;
                    const bagBid = bookSellOf(COWBELL_BAG_HRID);
                    return bagBid === null ? null : calculatePriceAfterTax(bagBid, COWBELL_BAG_TAX) / 10;
                }
                // Only the resolver's non-market sources pass as they are; an ordinary item's
                // market, custom or value-map figure needs a real order below
                if (resolved && NON_MARKET_SOURCES.has(resolved.source) && Number.isFinite(resolved.value)) {
                    return resolved.needsTax ? calculatePriceAfterTax(resolved.value) : resolved.value;
                }
                // The raw order on the mode's sell side: a custom sell price is no order anyone can sell
                // into, and must not hide one that is there either
                const sold = bookSellOf(hrid);
                return sold === null ? null : calculatePriceAfterTax(sold);
            };
            // A crate none of whose contents has a real order is worth zero, partly unpriced, like any
            // other output with none: the chain keeps its figure as a lower bound
            const containerValue = (hrid) => {
                const opened = untaxedContainerValue(hrid, {
                    containerDrops: (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null,
                    priceOf: contentPriceOf,
                });
                return opened && opened.value === null ? { value: 0, partlyUnpriced: true } : opened;
            };
            // Terminals counted at zero for want of a real order make the figure a lower bound
            const markZeroed = (result) => {
                const zeroed = (result.terminals ?? []).filter((t) => t.expected > 0 && noRealBid(t.itemHrid));
                if (zeroed.length === 0) return result;
                const partialItems = [...new Set([...result.partialItems, ...zeroed.map((t) => t.itemHrid)])];
                return { ...result, partial: true, partialItems, partlyUnpriced: true };
            };
            const chainDeps = {
                getItemDetails: (hrid) => dataManager.getItemDetails(hrid),
                isChainable: (hrid) => {
                    const details = dataManager.getItemDetails(hrid);
                    return Boolean(details?.equipmentDetail && details.alchemyDetail?.decomposeItems?.length);
                },
                priceOf,
                containerValue,
            };
            // A setup that needs a catalyst or tea with no real order on the mode's buy side cannot be bought,
            // whatever the value-map estimate says it costs, so it is not a candidate.
            const buyable = (result) =>
                ![result?.winningCatalystHrid, ...(result?.consumableCosts ?? []).map((c) => c?.itemHrid)]
                    .filter(Boolean)
                    .some((hrid) => isPriceEstimated(hrid, { context: 'profit', side: 'buy' }));
            const candidatesOf = (hrid) => {
                if (!decomposeCandidateCache.has(hrid)) {
                    let list = [];
                    try {
                        list = alchemyProfitCalculator()?.calculateCandidateResults?.('decompose', hrid) ?? [];
                        if (list.length === 0) {
                            list = [alchemyProfitCalculator()?.calculateDecomposeProfit(hrid, 0)].filter(Boolean);
                        }
                    } catch {
                        list = [];
                    }
                    decomposeCandidateCache.set(hrid, list.filter(buyable));
                }
                return decomposeCandidateCache.get(hrid);
            };
            const termsOf = (hrid) => {
                if (!decomposeTermsCache.has(hrid)) {
                    const outputs = dataManager.getItemDetails(hrid)?.alchemyDetail?.decomposeItems;
                    const terms = [];
                    for (const result of candidatesOf(hrid)) {
                        const stepTerms = decomposeStepTerms(result, outputs, chainDeps);
                        if (stepTerms) terms.push({ ...stepTerms, result });
                    }
                    decomposeTermsCache.set(hrid, terms);
                }
                return decomposeTermsCache.get(hrid);
            };
            const heightOf = (hrid, path = new Set()) => {
                if (decomposeHeightCache.has(hrid)) return decomposeHeightCache.get(hrid);
                if (path.has(hrid)) return Infinity;
                const inner = new Set([...path, hrid]);
                let height = 0;
                for (const output of dataManager.getItemDetails(hrid)?.alchemyDetail?.decomposeItems ?? []) {
                    if (!(Number(output?.count) > 0) || !chainDeps.isChainable(output.itemHrid)) continue;
                    height = Math.max(height, 1 + heightOf(output.itemHrid, inner));
                }
                // Path-independent either way: a cycle met below runs back through this gear
                decomposeHeightCache.set(hrid, height);
                return height;
            };

            // The fallback when the joint pick cannot run: a child step picks the setup
            // that maximizes the per-hour figure of its own sub-chain (input cost left at
            // 0, children memoised per price snapshot); the item's own top step then
            // re-picks over its candidates against those fixed children, with its real
            // buy price in. A step that cannot be scored per hour (some branch unpriced) falls
            // back to scoring its own outputs.
            const pickStep = (hrid, ownUseCost, getChild) => {
                const details = dataManager.getItemDetails(hrid);
                const candidates = candidatesOf(hrid);
                return (
                    bestSelfUseCandidate(
                        candidates,
                        (result) =>
                            selfUseDecomposeChain(hrid, {
                                ...chainDeps,
                                getDecompose: (h) => (h === hrid ? result : getChild(h)),
                                ownUseCost,
                            }),
                        'netPerHour'
                    ) ??
                    bestSelfUseCandidate(
                        candidates,
                        (result) => selfUseDecompose(result, details, { ownUseCost, priceOf, containerValue }),
                        'netPerHour'
                    )
                );
            };
            const step = (hrid) => {
                if (decomposeStepCache.has(hrid)) return decomposeStepCache.get(hrid);
                // Placeholder first, so a cycle back to this step reads as unknown
                decomposeStepCache.set(hrid, null);
                decomposeStepCache.set(hrid, pickStep(hrid, 0, step)?.result ?? null);
                return decomposeStepCache.get(hrid);
            };

            // The item is paid for in coins at the book: an estimated price is not one to buy at
            const askOf = (result) =>
                isPriceEstimated(itemHrid, { context: 'profit', side: 'buy' })
                    ? null
                    : (result?.requirementCosts?.[0]?.price ?? null);

            // Every step's setup chosen jointly on the whole chain's gold per hour, when the
            // tree can be priced and walks without a cycle or reaching the depth cap
            const ask = askOf(candidatesOf(itemHrid)[0]);
            if (ask !== null && Number.isFinite(Number(ask)) && heightOf(itemHrid) <= CHAIN_MAX_DEPTH) {
                const solved = maximizeChainRatio(itemHrid, { termsOf, rootCost: Number(ask) });
                if (solved) {
                    chain = selfUseDecomposeChain(itemHrid, {
                        ...chainDeps,
                        getDecompose: (h) => solved.selection.get(h) ?? null,
                        ownUseCost: ask,
                    });
                    // The calculator result the item's own step was priced with (its catalyst and teas)
                    if (chain) chain = markZeroed({ ...chain, topStep: solved.selection.get(itemHrid) });
                    return;
                }
            }

            const first = step(itemHrid);
            if (!first) return;
            const firstAsk = askOf(first);
            const top = firstAsk === null ? first : (pickStep(itemHrid, firstAsk, step)?.result ?? first);
            chain = selfUseDecomposeChain(itemHrid, {
                ...chainDeps,
                getDecompose: (h) => (h === itemHrid ? top : step(h)),
                ownUseCost: firstAsk,
            });
            // The calculator result the item's own step was priced with (its catalyst and teas)
            if (chain) chain = markZeroed({ ...chain, topStep: top });
        })();
    } catch (error) {
        console.error('[DecomposeChain] Chain failed for', itemHrid, error);
    }
    return chain;
}
