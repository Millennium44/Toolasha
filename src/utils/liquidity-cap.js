/**
 * The market-liquidity cap, at the display seam.
 *
 * `features/planner/market-liquidity.js` already measures the thing that
 * matters — how many units of an item actually change hands in a day — and the
 * goal planner bounds its gold rates with it. Every other profit surface kept
 * quoting the fiction: an alchemy ranking, an action-bar profit line or an
 * all-zones combat table would happily print 134.3B/hr for a method whose
 * output trades once a week. The price is real; the pace is not.
 *
 * This module is the one place those surfaces apply the same bound. It reuses
 * the planner's measurement (`sellThrottle`, `describeVelocity`) and its
 * wording — a capped figure carries `limited by market volume (~1/week)` and a
 * detail sentence naming the limiting item — so every surface says the same
 * thing about the same number.
 *
 * ## A display truth, not a calculator truth
 *
 * Nothing here mutates a calculator result another feature consumes. Callers
 * get a *copy* with the capped pace and a `liquidityLimit` marker on it; the
 * raw object keeps the raw claim. Net-worth, expected-value, the sim-vs-measured
 * calibration loop and the planner (which runs its own copy of this bound)
 * must keep reading uncapped figures, and they do, because they never come
 * through here.
 *
 * ## Unknowns, the planner's way
 *
 * An item the pooled history could not measure at all — the setting is off, the
 * server did not answer — bounds nothing: `absorbablePerHour` answers Infinity
 * for it, and crushing every rate because a third-party server is down would be
 * conservative in the way that unplugging the computer is. An item the history
 * *watched and saw nothing trade* is a measured zero and bounds all the way
 * down. Both behaviours are `market-liquidity.js`'s own, taken as-is.
 *
 * ## One switch for the whole display
 *
 * {@link LIQUIDITY_CAP_SETTING} (default on) turns the capping off display-wide
 * for a user who wants raw rates. It sits with the pricing settings, because it
 * is a statement about what a displayed rate means.
 *
 * ## Which copy of the measurement answers
 *
 * Same trick as `action-context.js` with the loadout store: in the production
 * multi-bundle build every bundle that imports this file would get its own copy
 * of `market-liquidity.js` and therefore its own volume cache, so at call time
 * the initialized shared copy on `window.Toolasha.Actions.marketLiquidity` is
 * preferred and the bundled import is the dev-build (single bundle) fallback.
 */

import config from '../core/config.js';
import bundledMarketLiquidity from '../features/planner/market-liquidity.js';
import { marketLiquidity as sharedMarketLiquidity } from './bundle-bridge.js';
import { runPool } from './async-pool.js';
import { isIronCowCharacter } from './ironcow-valuation.js';
import { formatKMB } from './formatters.js';
import { heldCoversBuy, HELD_STOCK_HOURS } from './held-stock.js';

/** The one checkbox that turns display-wide capping off */
export const LIQUIDITY_CAP_SETTING = 'profitCalc_liquidityCap';

/**
 * Matches `VOLUME_CONCURRENCY` in `market-liquidity.js` (itself matching
 * `MOOKET_CONCURRENCY` in `market-undercut-alerts.js` and
 * `price-target-alerts.js`) — the same politeness bound for the same
 * third-party pooled-history server, wherever it is asked from.
 */
const PREFETCH_CONCURRENCY = 4;

/**
 * Coins are not sold on the marketplace, so they bound nothing — the same
 * constant, for the same reason, as `market-liquidity.js`'s own `COIN_HRID`,
 * which `sellThrottle` filters on. Every path here has to filter it too:
 * `capProfitRate` inherits the filter by going through `sellThrottle`, but
 * `capProfitRateCached` walks the sells list itself, and a combat zone's drop
 * table always contains `/items/coin` at a large per-hour rate (see
 * `combat-sim-adapter.js`'s `calculateSimRevenue`). Warming it is a wasted
 * round trip; letting it into the cache would then let it bind every combat
 * row in the all-zones table to a "volume" for a thing nobody trades.
 */
const COIN_HRID = '/items/coin';

/**
 * The market-liquidity module that actually holds the volume cache.
 * @returns {Object} The planner's liquidity module
 */
function liquidity() {
    return sharedMarketLiquidity() || bundledMarketLiquidity;
}

/**
 * Whether displayed rates are being bounded at all.
 * @param {'buying'} [side] - Ask about the buying limit, which can be off on its own
 * @returns {boolean} True unless the user turned the cap off, or the character is an Iron Cow
 */
export function liquidityCapEnabled(side) {
    // An Iron Cow never sells on the market, so its trading pace bounds nothing an Iron Cow earns
    if (isIronCowCharacter()) return false;
    if (side === 'buying' && config.getSetting('profitCalc_liquidityCapBuying', true) === false) return false;
    return config.getSetting(LIQUIDITY_CAP_SETTING, true) !== false;
}

/**
 * What a profit calculation has to sell, whatever calculator said it.
 *
 * The three shapes the profit surfaces hold:
 *
 * - **gathering** (`calculateGatheringProfit`): `baseOutputs` is the drop table
 *   with per-hour unit rates. Processing Tea turns part of each raw stack into its
 *   processed item (`processingConversions`): the raw it consumes is never sold,
 *   so it comes off the raw item, and the processed item is sold in its place.
 * - **alchemy** (`alchemy-profit-calculator`): `dropRevenues`, minus the
 *   self-returned copies of the input, which are not sold. Each carries its `revenuePerHour`, so
 *   the cap bounds every output on its own rather than the whole rate by the slowest.
 * - **production** (`profit-calculator`): one output item at `itemsPerHour`,
 *   gourmet copies included since they are the same item. An enhanced upgrade output is
 *   split across its `outputVariants`, each sold at its own enhancement level.
 *
 * Essence and rare-find bonus drops (`bonusRevenue.bonusDrops`) are added for
 * any shape that has them.
 *
 * @param {Object|null} profitData - A calculator result
 * @returns {Array<{itemHrid: string, name: string|null, unitsPerHour: number, revenuePerHour?: number}>}
 */
export function sellsFromProfitData(profitData) {
    if (!profitData) return [];

    const sells = new Map();
    // A variant is its own book: +0 and +3 of one item are keyed apart, and only an enhanced
    // variant carries an `enhancementLevel` (the +0 shape is unchanged).
    const add = (itemHrid, name, unitsPerHour, enhancementLevel = 0, revenuePerHour = undefined) => {
        const units = Number(unitsPerHour) || 0;
        if (!itemHrid || units <= 0) return;
        const key = enhancementLevel > 0 ? `${itemHrid}:${enhancementLevel}` : itemHrid;
        const entry = sells.get(key) || { itemHrid, name: name || null, unitsPerHour: 0 };
        if (enhancementLevel > 0) entry.enhancementLevel = enhancementLevel;
        entry.unitsPerHour += units;
        if (revenuePerHour !== undefined) {
            entry.revenuePerHour = (entry.revenuePerHour ?? 0) + Number(revenuePerHour);
        }
        entry.name = entry.name || name || null;
        sells.set(key, entry);
    };

    if (Array.isArray(profitData.baseOutputs)) {
        // Summed per item first, so the raw a conversion consumes comes off the whole gathered rate
        const gathered = new Map();
        for (const output of profitData.baseOutputs) {
            if (!output?.itemHrid) continue;
            const entry = gathered.get(output.itemHrid) || { name: output.name, units: 0 };
            entry.units += Number(output.itemsPerHour) || 0;
            entry.name = entry.name || output.name;
            gathered.set(output.itemHrid, entry);
        }
        const conversions = Array.isArray(profitData.processingConversions) ? profitData.processingConversions : [];
        for (const conversion of conversions) {
            const entry = gathered.get(conversion?.rawItemHrid);
            if (entry) entry.units -= Number(conversion.rawConsumedPerHour) || 0;
        }
        for (const [itemHrid, entry] of gathered) add(itemHrid, entry.name, entry.units);
        for (const conversion of conversions) {
            add(conversion?.processedItemHrid, conversion?.processedItem, conversion?.conversionsPerHour);
        }
    } else if (Array.isArray(profitData.dropRevenues)) {
        for (const drop of profitData.dropRevenues) {
            if (drop?.isSelfReturn) continue;
            add(drop?.itemHrid, drop?.itemName, drop?.dropsPerHour, 0, drop?.revenuePerHour);
        }
    } else if (profitData.itemHrid) {
        const units = (Number(profitData.itemsPerHour) || 0) + (Number(profitData.gourmetBonusItems) || 0);
        const variants = Array.isArray(profitData.outputVariants) ? profitData.outputVariants : [];
        if (variants.length) {
            // An enhanced upgrade output sells at its floor/ceil levels, split by their weights
            for (const variant of variants) {
                add(
                    variant.itemHrid || profitData.itemHrid,
                    profitData.itemName || null,
                    units * (Number(variant.weight) || 0),
                    Number(variant.enhancementLevel) || 0
                );
            }
        } else {
            add(profitData.itemHrid, profitData.itemName || null, units);
        }
    }

    // Bonus-drop rates are per base action (profit-display scales them by efficiency itself), while the
    // outputs above already are. Gathering and production repeat their bonus rolls with efficiency, so
    // without this a rare find's units a day were short by the whole efficiency bonus
    const scalesBonus =
        !Array.isArray(profitData.dropRevenues) &&
        (Array.isArray(profitData.baseOutputs) || Boolean(profitData.itemHrid));
    const repeats = scalesBonus ? Number(profitData.efficiencyMultiplier) : 1;
    const bonusScale = repeats > 0 ? repeats : 1;
    for (const drop of profitData.bonusRevenue?.bonusDrops || []) {
        add(drop?.itemHrid, drop?.itemName, (Number(drop?.dropsPerHour) || 0) * bonusScale);
    }

    return [...sells.values()];
}

/**
 * How many units of an item change hands in a day, from the shared volume cache.
 *
 * The planner's own measurement (`dailyVolume`), reached through the one copy
 * that holds the cache — for a surface that wants the raw figure rather than a
 * throttled rate. Never throws: a failed lookup answers "unknown".
 *
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel=0] - Which variant
 * @returns {Promise<{itemHrid: string, unitsPerDay: number, days: number, known: boolean}>}
 *   `known` is false when nothing could be measured, which is not a measured zero
 */
export async function itemDailyVolume(itemHrid, enhancementLevel = 0) {
    try {
        return await liquidity().dailyVolume(itemHrid, enhancementLevel);
    } catch (error) {
        console.error(`[LiquidityCap] Measuring volume for ${itemHrid} failed:`, error);
        return { itemHrid, unitsPerDay: 0, days: 0, known: false };
    }
}

/**
 * Whether an item's traded volume has been measured under the history source and
 * setting that are current now — read from the cache, never a lookup. A failed or
 * unavailable lookup (history off, the pool unreachable) is not a measurement, and
 * neither is one made before the pooled-history setting changed.
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel=0] - Which variant
 * @returns {boolean}
 */
export function hasMeasuredVolume(itemHrid, enhancementLevel = 0) {
    try {
        return liquidity().cachedDailyVolume(itemHrid, enhancementLevel)?.known === true;
    } catch (error) {
        console.error(`[LiquidityCap] Reading the cached volume for ${itemHrid} failed:`, error);
        return false;
    }
}

/**
 * An item's traded volume as already measured, read from the cache and never looked up.
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel=0] - Which variant
 * @returns {{itemHrid: string, unitsPerDay: number, days: number, known: boolean}|null}
 *   `null` when nothing has measured it (not a measured zero)
 */
export function cachedItemVolume(itemHrid, enhancementLevel = 0) {
    try {
        return liquidity().cachedDailyVolume(itemHrid, enhancementLevel) || null;
    } catch (error) {
        console.error(`[LiquidityCap] Reading the cached volume for ${itemHrid} failed:`, error);
        return null;
    }
}

/**
 * Warm the shared volume cache for a batch of items, before bounding a lot of
 * rows one at a time.
 *
 * Mirrors `market-liquidity.js`'s own internal prefetch, for a caller that
 * does not hold that module directly — this file is already the one place
 * that resolves which copy of it (shared or bundled) is live, see
 * {@link liquidity}. A table with a hundred rows asking `capProfitRate` for
 * one item apiece used to let only one row's fetch occupy a network slot
 * while the other three sat idle until that row finished; letting every row's
 * item queue onto the same four slots keeps the bound continuously busy
 * instead of mostly idle between rows, without asking for more of it at once.
 *
 * @param {Array<{itemHrid: string, enhancementLevel?: number}>} items - Items to warm
 * @param {(done: number, total: number) => void} [onProgress] - Called with `(0, total)` before the
 *   first lookup and again as each distinct item's lookup finishes, so a caller can show a count
 *   while a long sweep runs. A throwing callback never stops the sweep.
 * @returns {Promise<void>}
 */
export async function prefetchLiquidity(items, onProgress) {
    const { dailyVolume } = liquidity();
    const wanted = new Map();
    for (const item of items || []) {
        if (!item?.itemHrid || item.itemHrid === COIN_HRID) continue;
        const enhancementLevel = item.enhancementLevel || 0;
        wanted.set(`${item.itemHrid}:${enhancementLevel}`, { itemHrid: item.itemHrid, enhancementLevel });
    }

    const total = wanted.size;
    let done = 0;
    const report = () => {
        if (typeof onProgress !== 'function') return;
        try {
            onProgress(done, total);
        } catch (error) {
            console.error('[LiquidityCap] Progress callback failed:', error);
        }
    };
    report();

    await runPool([...wanted.values()], PREFETCH_CONCURRENCY, async ({ itemHrid, enhancementLevel }) => {
        try {
            await dailyVolume(itemHrid, enhancementLevel);
        } catch (error) {
            // dailyVolume already settles its own failures as "unknown"; this
            // is a second net, not the one doing the real work.
            console.error(`[LiquidityCap] Prefetching volume for ${itemHrid} failed:`, error);
        }
        done += 1;
        report();
    });
}

/**
 * The answer both cap functions give for a rate the market cuts.
 * @param {number} raw - The unbounded rate
 * @param {{throttle: number, binding: Object, short: Array<Object>, pace: number}} bound
 * @param {Object} market - The liquidity module that measured it
 * @returns {{goldPerHour: number, capped: boolean, limit: Object}}
 */
function boundedRate(raw, bound, market) {
    const { throttle, binding, pace = throttle } = bound;
    const velocity = market.describeVelocity(binding.volume);
    return {
        goldPerHour: raw * throttle,
        capped: true,
        limit: {
            kind: 'volume',
            note: `limited by market volume (${velocity})`,
            detail: market.describeBound(bound),
            itemHrid: binding.itemHrid,
            itemName: market.soldName(binding),
            velocity,
            throttle,
            pace,
        },
    };
}

/**
 * @param {Object} answer - A cap answer
 * @param {Array<Object>|undefined} unmeasured - The sells with no measured volume
 * @returns {Object} The answer, carrying them only when there are any
 */
function withUnmeasured(answer, unmeasured) {
    return unmeasured?.length ? { ...answer, unmeasured } : answer;
}

/**
 * The bought items a method names that can hold it back: none while the buying limit is off, which takes the shop
 * top-up with it, since that only answers a market too thin to buy from.
 * @param {Array<Object>|undefined} buys
 * @returns {Array<{itemHrid: string, unitsPerHour: number, held?: number, enhancementLevel?: number}>}
 */
function buyList(buys) {
    if (!liquidityCapEnabled('buying')) return [];
    return (Array.isArray(buys) ? buys : []).filter(
        (bought) => bought?.itemHrid && bought.itemHrid !== COIN_HRID && Number(bought.unitsPerHour) > 0
    );
}

/**
 * The fastest a method can run on what can be had of its inputs: the share of the trade the player takes (the same
 * {@link liquidityShare} as selling) plus what is held, spread over {@link HELD_STOCK_HOURS}. An input with no
 * measured volume bounds nothing, as an unmeasured output does.
 * @param {Object} market - The liquidity module
 * @param {Array<Object>} buys - From {@link buyList}
 * @param {Array<Object|null>} volumes - One per entry, null where the stock covers it
 * @returns {{pace: number, binding: Object|null, unmeasured: Array<Object>}} `pace` is 1 where nothing binds
 */
function boundBuys(market, buys, volumes) {
    let pace = 1;
    let binding = null;
    const unmeasured = [];
    buys.forEach((bought, index) => {
        if (heldCoversBuy(bought)) return;
        const volume = volumes[index];
        if (!volume?.known) {
            unmeasured.push({ ...bought, bought: true });
            return;
        }
        const allowed = market.absorbablePerHour(volume) + (Number(bought.held) || 0) / HELD_STOCK_HOURS;
        const share = Math.min(1, allowed / bought.unitsPerHour);
        if (share < pace) {
            pace = share;
            binding = { ...bought, volume, share };
        }
    });
    return { pace, binding, unmeasured };
}

/**
 * The share of each output the market takes, from what is already measured: an unmeasured one bounds nothing.
 * @param {Object} market - The liquidity module
 * @param {Array<Object>} list - Sells
 * @returns {Array<{sold: Object, volume: Object|null, share: number}>}
 */
function cachedShares(market, list) {
    return list.map((sold) => {
        const volume = market.cachedDailyVolume(sold.itemHrid, sold.enhancementLevel || 0);
        // Nothing cached yet contributes no limit, not a zero
        const allowed = volume ? market.absorbablePerHour(volume) : Infinity;
        return { sold, volume, share: Number.isFinite(allowed) ? Math.min(1, allowed / sold.unitsPerHour) : 1 };
    });
}

/**
 * The answer for a rate held by selling, buying or both. The tighter of the two is the one named.
 * @param {number} raw - The unbounded rate
 * @param {Object|null} sell - From `boundPace`/`sellThrottle`, already held to the buying pace
 * @param {number} sellAlone - The throttle selling alone would give
 * @param {ReturnType<typeof boundBuys>} buy
 * @param {Object} market - The liquidity module
 * @returns {{goldPerHour: number, capped: boolean, limit: Object|null, unmeasured?: Array<Object>}}
 */
function boundAnswer(raw, sell, sellAlone, buy, market) {
    const throttle = sell ? sell.throttle : buy.pace;
    // How fast the run goes, which an unsold output can leave above the share of the rate that is kept
    const pace = sell ? (sell.pace ?? throttle) : buy.pace;
    const unmeasured = [...(sell?.unmeasured || []), ...buy.unmeasured];
    if (!(throttle < 1)) return withUnmeasured({ goldPerHour: raw, capped: false, limit: null }, unmeasured);
    // Where no output is slower than the buying pace, buying is what holds it, however selling alone would price
    if (buy.binding && (buy.pace < sellAlone || !sell?.binding)) {
        const { binding } = buy;
        const velocity = market.describeVelocity(binding.volume);
        const traded = binding.volume?.unitsPerDay > 0 ? `trades ${velocity}` : velocity;
        const name = market.soldName(binding);
        const held = Number(binding.held) || 0;
        const level = binding.enhancementLevel > 0 ? ` +${binding.enhancementLevel}` : '';
        const detail =
            `${name}${level} ${traded}, and you are not the only buyer; this uses about ` +
            `${formatKMB(Math.round(binding.unitsPerHour))} an hour` +
            (held > 0 ? ` (your ${formatKMB(held)} held are counted over a day of running)` : '') +
            '.' +
            (sell?.binding ? ` ${market.describeBound(sell)}` : '');
        return withUnmeasured(
            {
                goldPerHour: raw * throttle,
                capped: true,
                limit: {
                    kind: 'buying',
                    note: `limited by buying (${velocity})`,
                    detail,
                    itemHrid: binding.itemHrid,
                    itemName: name,
                    velocity,
                    throttle,
                    pace,
                },
            },
            unmeasured
        );
    }
    if (!sell?.binding) return withUnmeasured({ goldPerHour: raw, capped: false, limit: null }, unmeasured);
    return withUnmeasured(boundedRate(raw, sell, market), unmeasured);
}

/**
 * Bound one displayed rate by how fast its outputs actually sell.
 *
 * The uncapped answer comes back for: a rate that earns nothing (there is
 * nothing to bound), a rate that names nothing it sells (bounding a guess would
 * be a different bug), a liquid market, an unmeasurable one, or the setting
 * being off.
 *
 * A rate that names what it buys (`buys`) is held to that too: see {@link boundBuys}.
 *
 * @param {Object} rate - `{goldPerHour, sells: [{itemHrid, unitsPerHour, revenuePerHour?}],
 *   buys?: [{itemHrid, unitsPerHour, held?, enhancementLevel?}]}`
 * @returns {Promise<{goldPerHour: number, capped: boolean, limit: Object|null, unmeasured?: Array<Object>}>}
 *   The pace the market will pay, whether it was cut, and — when it was — a
 *   marker payload in the planner's wording: `note` for the visible text,
 *   `detail` for the tooltip naming the limiting item and its traded volume.
 *   `unmeasured` (only when there are any) is the sells entries whose volume
 *   could not be measured, which bounded nothing. A bought one carries `bought: true`.
 */
export async function capProfitRate({ goldPerHour, sells, buys } = {}) {
    const raw = Number(goldPerHour) || 0;
    const uncapped = { goldPerHour: raw, capped: false, limit: null };

    if (raw <= 0 || !liquidityCapEnabled()) return uncapped;

    const list = (Array.isArray(sells) ? sells : []).filter((sold) => sold?.itemHrid && Number(sold.unitsPerHour) > 0);
    const bought = buyList(buys);
    if (!list.length && !bought.length) return uncapped;

    try {
        const market = liquidity();
        const volumes = new Array(bought.length).fill(null);
        await runPool(
            bought.map((item, index) => ({ item, index })),
            PREFETCH_CONCURRENCY,
            async ({ item, index }) => {
                if (heldCoversBuy(item)) return;
                volumes[index] = await itemDailyVolume(item.itemHrid, item.enhancementLevel || 0);
            }
        );
        const buy = boundBuys(market, bought, volumes);
        if (!list.length) return withShopRest(boundAnswer(raw, null, 1, buy, market), raw, list, bought);
        const sell = await market.sellThrottle(list, raw, buy.pace);
        // Selling alone, from what was just measured: a second lookup would ask again for every unmeasured item
        const sellAlone = buy.binding ? market.boundPace(raw, cachedShares(market, list)).throttle : 1;
        return withShopRest(boundAnswer(raw, sell, sellAlone, buy, market), raw, list, bought);
    } catch (error) {
        console.error('[LiquidityCap] Bounding a displayed rate failed:', error);
        return uncapped;
    }
}

/**
 * Bound one displayed rate, but only where the answer is already known.
 *
 * Same arithmetic as {@link capProfitRate} — same throttle formula, same
 * marker shape — but it never starts a lookup. It reads the planner's
 * `cachedDailyVolume` instead of `dailyVolume`, so an item with nothing
 * cached yet contributes no limit, exactly as an unknown volume does in the
 * fetching path; it simply never gets the chance to become known from this
 * call. Callers who need every possible cap have to keep calling
 * {@link capProfitRate}, or warm the cache first with
 * {@link prefetchLiquidity} — this function is for a surface that has
 * decided a lookup per row is not affordable (the all-zones table, whose
 * per-row `await capProfitRate` used to add up to a lookup per distinct drop
 * item across the whole ranking and got the pooled host to refuse the run
 * outright).
 *
 * Deliberately synchronous — there is no `await` anywhere in this function,
 * which is the point: nothing here can start a network request.
 *
 * @param {Object} rate - `{goldPerHour, sells: [{itemHrid, unitsPerHour, revenuePerHour?}]}`
 * @returns {{goldPerHour: number, capped: boolean, limit: Object|null}} Same
 *   shape as {@link capProfitRate}'s resolved value
 */
export function capProfitRateCached({ goldPerHour, sells, buys } = {}) {
    const answer = boundCached({ goldPerHour, sells, buys });
    return answer.capped ? withShopRest(answer, Number(goldPerHour) || 0, sells, buys) : answer;
}

/**
 * Where an item the shop also sells is what cannot be bought fast enough, the run need not slow down for it: the rest
 * comes from the shop, at what the shop asks over the price the rate was worked out with. The better of the two is the
 * answer.
 * @param {Object} limited - The answer held to the market
 * @param {number} raw - The unbounded rate
 * @param {Array<Object>} sells
 * @param {Array<Object>} buys - A shop-sold one carries `shopExtraPerHour`
 * @returns {Object} `limited`, or the faster one: its limit notes `rest from the shop` and lists `shopItems`
 */
function withShopRest(limited, raw, sells, buys) {
    let best = limited;
    let current = limited;
    let rest = buyList(buys);
    let cost = 0;
    const fromShop = [];
    while (current.limit?.kind === 'buying') {
        const { itemHrid } = current.limit;
        const shopSold = rest.filter((bought) => bought.itemHrid === itemHrid && bought.shopExtraPerHour > 0);
        if (!shopSold.length) break;
        rest = rest.filter((bought) => !shopSold.includes(bought));
        cost += shopSold.reduce((sum, bought) => sum + bought.shopExtraPerHour, 0);
        fromShop.push(shopSold[0]);
        current = boundCached({ goldPerHour: raw - cost, sells, buys: rest });
        if (current.goldPerHour <= best.goldPerHour) continue;
        const names = fromShop.map((bought) => bought.name || bought.itemHrid).join(', ');
        const detail = `The market is too thin for ${names}, so the rest is bought at the shop.`;
        const limit = current.limit
            ? {
                  ...current.limit,
                  note: `${current.limit.note}, rest from the shop`,
                  detail: `${current.limit.detail} ${detail}`,
              }
            : { kind: 'shop', itemHrid: fromShop[0].itemHrid, note: 'rest from the shop', detail };
        best = { ...current, capped: true, limit: { ...limit, shopItems: fromShop.map((bought) => bought.itemHrid) } };
    }
    return best;
}

/** {@link capProfitRateCached}, held to the market alone */
function boundCached({ goldPerHour, sells, buys }) {
    const raw = Number(goldPerHour) || 0;
    const uncapped = { goldPerHour: raw, capped: false, limit: null };

    if (raw <= 0 || !liquidityCapEnabled()) return uncapped;

    const list = (Array.isArray(sells) ? sells : []).filter(
        (sold) => sold?.itemHrid && sold.itemHrid !== COIN_HRID && Number(sold.unitsPerHour) > 0
    );
    const bought = buyList(buys);
    if (!list.length && !bought.length) return uncapped;

    try {
        const market = liquidity();
        const volumes = bought.map((item) =>
            heldCoversBuy(item) ? null : market.cachedDailyVolume(item.itemHrid, item.enhancementLevel || 0)
        );
        const buy = boundBuys(market, bought, volumes);
        if (!list.length) return boundAnswer(raw, null, 1, buy, market);
        const shares = cachedShares(market, list);
        const bound = market.boundPace(raw, shares, buy.pace);
        const unmeasured = shares.filter(({ volume }) => !volume?.known).map(({ sold }) => sold);
        const sell = unmeasured.length ? { ...bound, unmeasured } : bound;
        const sellAlone = buy.binding ? market.boundPace(raw, shares).throttle : 1;
        return boundAnswer(raw, sell, sellAlone, buy, market);
    } catch (error) {
        console.error('[LiquidityCap] Bounding a displayed rate from cache failed:', error);
        return uncapped;
    }
}

/**
 * A calculator result, copied with its displayed pace bounded.
 *
 * Only the pace claims move: `profitPerHour` and `profitPerDay` are throttled,
 * the raw hourly figure is kept on `uncappedProfitPerHour`, and the marker
 * payload lands on `liquidityLimit`. Per-action margins are left alone — the
 * margin on one action is real, it is the actions-per-hour of *selling* that
 * the market disputes. The original object is never touched.
 *
 * @param {Object|null} profitData - A calculator result
 * @param {Array<Object>} [sells] - Override the extracted sells list
 * @returns {Promise<Object|null>} The same object when nothing binds, a bounded
 *   copy when something does
 */
export async function capProfitData(profitData, sells = null) {
    if (!profitData) return profitData;
    // Personal-use mode assumes nothing is sold, so sale volume cannot throttle it
    if (profitData.excludeSellTax) return profitData;

    const bounded = await capProfitRate({
        goldPerHour: profitData.profitPerHour,
        sells: sells ?? sellsFromProfitData(profitData),
    });
    if (!bounded.capped) return profitData;

    const copy = {
        ...profitData,
        profitPerHour: bounded.goldPerHour,
        uncappedProfitPerHour: Number(profitData.profitPerHour) || 0,
        liquidityLimit: bounded.limit,
    };
    if (Number.isFinite(profitData.profitPerDay)) {
        copy.profitPerDay = profitData.profitPerDay * bounded.limit.throttle;
    }
    return copy;
}

/** &, <, >, " made safe for text and title attributes */
function escapeHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The visible marker a capped figure carries — never render one without it.
 *
 * Full form prints the planner's note (`limited by market volume (~1/week)`);
 * the compact form, for tight table cells, prints `vol-capped` (`buy-capped` where buying holds it). Both carry the
 * note and the item-naming detail in the tooltip.
 *
 * @param {Object|null} limit - The `limit` payload from {@link capProfitRate}
 * @param {Object} [options] - Options
 * @param {boolean} [options.compact=false] - Short text for narrow cells
 * @returns {string} HTML, empty when there is no cap to mark
 */
export function liquidityMarkerHtml(limit, { compact = false } = {}) {
    if (!limit) return '';
    const title = escapeHtml(`${limit.note} — ${limit.detail}`);
    const short = limit.kind === 'buying' || limit.kind === 'shop' ? 'buy-capped' : 'vol-capped';
    const text = compact ? short : escapeHtml(limit.note);
    return (
        `<span title="${title}" style="font-size:0.85em; margin-left:4px; padding:0 3px; border-radius:2px; ` +
        `background:rgba(255,183,77,0.14); color:#ffb74d; cursor:help; white-space:nowrap;">${text}</span>`
    );
}

export default {
    LIQUIDITY_CAP_SETTING,
    liquidityCapEnabled,
    sellsFromProfitData,
    itemDailyVolume,
    hasMeasuredVolume,
    prefetchLiquidity,
    capProfitRate,
    capProfitRateCached,
    capProfitData,
    liquidityMarkerHtml,
};
