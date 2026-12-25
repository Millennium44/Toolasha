/**
 * How to spend a stack of dungeon tokens: the arithmetic, with no DOM and no
 * network, so it can be tested on its own.
 *
 * The most net gold the tokens can buy, in whole items, each item held to what
 * the market could absorb from you in the chosen window. Buying by gold per
 * token alone is not that: 1,114 tokens on a 600-token item strand 514 that a
 * slightly worse 1,000-token item would have used, which has cost up to a
 * quarter of the gold. So the split is an exact bounded knapsack
 * ({@link bestQuantities}), and buying by gold per token is what it is measured
 * against, what wins a tie, and the fallback when the exact answer would take
 * too long.
 */

/** Opening window, in days, for the volume cap */
export const DEFAULT_CAP_DAYS = 3;

/** Opening share of an item's traded volume one seller is assumed to take, in percent */
export const DEFAULT_CAP_SHARE_PERCENT = 25;

/**
 * Opening hold threshold: an item only gets tokens if its gold/token is at least this
 * percent of the best purchasable item's gold/token. 0 disables the threshold.
 */
export const DEFAULT_HOLD_PERCENT = 80;

/**
 * How many of an item the market could take from you.
 *
 * @param {{unitsPerDay: number, known: boolean}|null} volume - The pooled-history measurement;
 *   `known: false` (or null) is "nothing could be measured", not a measured zero
 * @param {Object} options
 * @param {number} options.days - Window in days
 * @param {number} options.sharePercent - Share of the traded volume, in percent
 * @param {boolean} [options.includeUnmeasured=false] - Leave unmeasured items uncapped instead of at 0
 * @returns {{cap: number, measured: boolean, unitsPerDay: number|null}} `cap` is a whole
 *   number of items, or Infinity for an unmeasured item the user chose to include
 */
export function volumeCap(volume, { days, sharePercent, includeUnmeasured = false }) {
    if (!volume?.known) {
        return { cap: includeUnmeasured ? Number.POSITIVE_INFINITY : 0, measured: false, unitsPerDay: null };
    }
    const perDay = Math.max(0, Number(volume.unitsPerDay) || 0);
    const window = Math.max(0, Number(days) || 0);
    const share = Math.max(0, Number(sharePercent) || 0) / 100;
    return { cap: Math.floor(perDay * window * share + 1e-9), measured: true, unitsPerDay: perDay };
}

/**
 * The most table cells the exact split may fill, a few milliseconds of work. Past it the plan buys by gold per
 * token: that is less than one purchase short of the best split, and tokens for thousands of purchases make one small.
 */
export const MAX_SPLIT_CELLS = 2_000_000;

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

/**
 * Buy by gold per token, best first: each item takes what it can of what the ones before it left.
 * @param {Array<{cost: number, netValue: number, limit: number}>} items - Best gold/token first
 * @param {number} tokens
 * @returns {number[]} Purchases of each item
 */
function greedyQuantities(items, tokens) {
    let remaining = tokens;
    return items.map(({ cost, limit }) => {
        const quantity = Math.max(0, Math.min(Math.floor(remaining / cost), limit));
        remaining -= quantity * cost;
        return quantity;
    });
}

/**
 * The purchases worth the most gold: a bounded knapsack, solved exactly.
 *
 * The items at the lowest cost are kept out of the table. Whatever the others leave, items that all cost the same
 * are best bought dearest first, so their share follows from the tokens left. That keeps the table small: the
 * lowest cost is usually the 1-token essence, and the rest share a divisor in the hundreds, which becomes the step.
 *
 * @param {Array<{cost: number, netValue: number, limit: number}>} items - Best gold/token first; every
 *   `netValue` above 0; `limit` is the most purchases of it, or Infinity
 * @param {number} tokens - Whole tokens to spend
 * @returns {number[]} Purchases of each item; the gold-per-token ones when nothing beats them, or when the
 *   exact answer would pass {@link MAX_SPLIT_CELLS}
 */
export function bestQuantities(items, tokens) {
    const greedy = greedyQuantities(items, tokens);
    const goldOf = (quantities) => quantities.reduce((sum, quantity, i) => sum + quantity * items[i].netValue, 0);
    // Every item at its cap already: nothing left to rearrange
    if (greedy.every((quantity, i) => quantity >= items[i].limit)) return greedy;
    if (items.some((item) => !Number.isInteger(item.cost))) return greedy;

    const lowest = Math.min(...items.map((item) => item.cost));
    const fillers = items.map((_, i) => i).filter((i) => items[i].cost === lowest);
    // Dearest first already: at one cost, gold per token and gold rank alike
    const others = items.map((_, i) => i).filter((i) => items[i].cost !== lowest);
    if (!others.length) return greedy;
    const step = others.reduce((divisor, i) => gcd(items[i].cost, divisor), 0);
    const cells = Math.floor(tokens / step) + 1;

    // Each item as lots of 1, 2, 4 … purchases, which between them make every quantity up to its limit
    const lots = [];
    for (const i of others) {
        let left = Math.min(items[i].limit, Math.floor(tokens / items[i].cost));
        for (let size = 1; left > 0; size *= 2) {
            const quantity = Math.min(size, left);
            left -= quantity;
            lots.push({ i, quantity, cells: (quantity * items[i].cost) / step, gold: quantity * items[i].netValue });
        }
    }
    if (lots.length * cells > MAX_SPLIT_CELLS) return greedy;

    // best[c]: the most gold from the table's items for at most c steps of tokens
    const best = new Float64Array(cells);
    const taken = lots.map((lot) => {
        const took = new Uint8Array(cells);
        for (let c = cells - 1; c >= lot.cells; c -= 1) {
            const gold = best[c - lot.cells] + lot.gold;
            if (gold > best[c]) {
                best[c] = gold;
                took[c] = 1;
            }
        }
        return took;
    });

    let bestCell = 0;
    let bestGold = -1;
    for (let c = 0; c < cells; c += 1) {
        let gold = best[c];
        let left = tokens - c * step;
        for (const i of fillers) {
            const quantity = Math.min(Math.floor(left / lowest), items[i].limit);
            left -= quantity * lowest;
            gold += quantity * items[i].netValue;
        }
        if (gold > bestGold) {
            bestGold = gold;
            bestCell = c;
        }
    }
    // A tie stays with gold per token; the margin is for float sums of the same gold in another order
    if (!(bestGold > goldOf(greedy) * (1 + 1e-12))) return greedy;

    const quantities = items.map(() => 0);
    const left = tokens - bestCell * step;
    greedyQuantities(
        fillers.map((i) => items[i]),
        left
    ).forEach((quantity, k) => {
        quantities[fillers[k]] = quantity;
    });
    for (let k = lots.length - 1, c = bestCell; k >= 0; k -= 1) {
        if (!taken[k][c]) continue;
        quantities[lots[k].i] += lots[k].quantity;
        c -= lots[k].cells;
    }
    return quantities;
}

/**
 * Allocate tokens across the shop's items.
 *
 * Once the best items hit their volume caps, the rest would go
 * into whatever is next in line — often a far worse item, at prices that will
 * recover as volume trades. `holdPercent` keeps those leftovers uncommitted
 * instead: an item only receives tokens if its gold/token is at least
 * `holdPercent`% of the best purchasable item's gold/token. Tokens an
 * otherwise-purchasable item would have taken, but didn't because of the
 * threshold, are reported separately as `held` ("held for next run"), distinct
 * from `leftover` (tokens nothing at all could absorb).
 *
 * @param {Object} input
 * @param {Array<{itemHrid: string, name: string, cost: number, outputCount?: number, netValue: number|null}>}
 *   input.offers - What the shop sells for this token, per purchase: `cost` tokens buys `outputCount` units
 *   (default 1), worth `netValue` after market tax in all, null when the item has no price
 * @param {number} input.tokens - Tokens held
 * @param {Object<string, {cap: number, measured: boolean}>} input.caps - Per-item cap, by hrid;
 *   an item with no entry is treated as unmeasured with a cap of 0
 * @param {number} [input.holdPercent=0] - The hold threshold, in percent of the best purchasable
 *   item's gold/token; 0 disables it (every purchasable item is spent on, as before)
 * @param {Iterable<string>} [input.skip] - Item hrids the player chose not to buy; they get no
 *   tokens, do not set the best gold/token, and read `skipped`
 * @returns {{rows: Array<Object>, spent: number, held: number, leftover: number, gold: number}}
 *   One row per offer, best gold/token first, each with `quantity`, `tokens`,
 *   `gold`, `goldPerToken`, `cap`, `measured` and `reason` — why the quantity is
 *   what it is (`volume`, `tokens`, `no-price`, `unprofitable`, `no-volume`,
 *   `below-threshold`, or `skipped`). `tokens` is an item under its cap:
 *   the tokens ran out, or are worth more on the other rows. `held` is
 *   tokens withheld by the threshold; `leftover` is tokens nothing could buy
 *   even without it.
 */
export function planTokenSpend({ offers, tokens, caps, holdPercent = 0, skip = null }) {
    const startingTokens = Math.max(0, Math.floor(Number(tokens) || 0));
    const skipped = new Set(skip || []);
    const ranked = (offers || [])
        .filter((offer) => offer?.itemHrid && offer.cost > 0)
        .map((offer) => ({
            ...offer,
            goldPerToken: offer.netValue > 0 ? offer.netValue / offer.cost : 0,
        }))
        .sort((a, b) => b.goldPerToken - a.goldPerToken || a.cost - b.cost);

    const purchaseCapOf = (offer, capInfo) => {
        // `cap` counts units sold; a purchase that yields several units uses up that many
        const perPurchase = offer.outputCount > 0 ? offer.outputCount : 1;
        return Math.floor(capInfo.cap / perPurchase);
    };

    // The bar: the highest gold/token among items with a price that the plan could
    // buy at least one of — capped-and-affordable, or uncapped/unmeasured-but-included.
    // Ranked is already sorted best-first, so the first one that qualifies is it.
    let bestGoldPerToken = 0;
    for (const offer of ranked) {
        if (skipped.has(offer.itemHrid)) continue;
        if (!(offer.netValue > 0)) continue;
        const capInfo = caps?.[offer.itemHrid] || { cap: 0, measured: false };
        if (!capInfo.measured && !(capInfo.cap > 0)) continue;
        if (!(purchaseCapOf(offer, capInfo) >= 1)) continue;
        if (offer.cost > startingTokens) continue;
        bestGoldPerToken = offer.goldPerToken;
        break;
    }
    const bar = bestGoldPerToken * (Math.max(0, Number(holdPercent) || 0) / 100);

    // What the plan spends on: buyable, and at or above the bar. A relative tolerance: two independently rounded
    // ratios exactly on the bar (12 × 0.8 = 9.600000000000001 against 9.6) must count as meeting it.
    const belowBar = (offer) => bar > 0 && offer.goldPerToken < bar * (1 - 1e-9);
    const spendable = ranked.filter((offer) => {
        if (skipped.has(offer.itemHrid) || !(offer.netValue > 0) || belowBar(offer)) return false;
        return purchaseCapOf(offer, caps?.[offer.itemHrid] || { cap: 0 }) >= 1;
    });
    const bought = new Map();
    bestQuantities(
        spendable.map((offer) => ({
            cost: offer.cost,
            netValue: offer.netValue,
            limit: purchaseCapOf(offer, caps[offer.itemHrid]),
        })),
        startingTokens
    ).forEach((quantity, i) => bought.set(spendable[i], quantity));

    let remaining = startingTokens;
    let gold = 0;
    let held = 0;
    // Lazily seeded with `remaining` the first time a row falls below the bar; every
    // later below-bar row (goldPerToken only ever falls, since rows are sorted) draws
    // from this same pool, so the reported `held` total is not overcounted.
    let holdPool = null;
    const rows = ranked.map((offer) => {
        const capInfo = caps?.[offer.itemHrid] || { cap: 0, measured: false };
        const row = {
            itemHrid: offer.itemHrid,
            name: offer.name,
            cost: offer.cost,
            netValue: offer.netValue,
            goldPerToken: offer.goldPerToken,
            cap: capInfo.cap,
            measured: capInfo.measured,
            unitsPerDay: capInfo.unitsPerDay ?? null,
            quantity: 0,
            tokens: 0,
            gold: 0,
            reason: null,
        };

        if (skipped.has(offer.itemHrid)) {
            // Left out by the player: its tokens stay unspent and show as left over
            row.reason = 'skipped';
            return row;
        }
        if (!(offer.netValue > 0)) {
            row.reason = offer.netValue === null || offer.netValue === undefined ? 'no-price' : 'unprofitable';
            return row;
        }
        if (!capInfo.measured && !(capInfo.cap > 0)) {
            row.reason = 'no-volume';
            return row;
        }

        const purchaseCap = purchaseCapOf(offer, capInfo);

        if (belowBar(offer)) {
            // Below the bar: not spent on for real, but report what it would have
            // taken, so the tokens read as held rather than vanishing from the total
            if (holdPool === null) holdPool = remaining;
            const affordable = Math.floor(holdPool / offer.cost);
            const quantity = Math.max(0, Math.min(affordable, purchaseCap));
            holdPool -= quantity * offer.cost;
            held += quantity * offer.cost;
            row.reason = 'below-threshold';
            return row;
        }

        const quantity = bought.get(offer) || 0;
        row.quantity = quantity;
        row.tokens = quantity * offer.cost;
        row.gold = quantity * offer.netValue;
        row.reason = quantity >= purchaseCap ? 'volume' : 'tokens';
        remaining -= row.tokens;
        gold += row.gold;
        return row;
    });

    return { rows, spent: startingTokens - remaining, held, leftover: remaining - held, gold };
}

export default { DEFAULT_CAP_DAYS, DEFAULT_CAP_SHARE_PERCENT, DEFAULT_HOLD_PERCENT, volumeCap, planTokenSpend };
