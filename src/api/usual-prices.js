/**
 * What an item usually costs, remembered from the hourly market files.
 *
 * Net worth needs to know what a fake sell offer stands in for. The average paid and the game's value cannot say it:
 * a few trades at a silly price lift both (Blueberry Cake on 2026-12-30: listed at 900 billion, an average of 1.7M
 * over 258 trades, normally 900 to 1,300). So each file teaches one price per item and level, by these rules:
 *
 * - Only a lowest sell offer within {@link ABSURD_FACTOR} times of what else that file knows (the larger of the average
 *   paid, the game's value and the best buy offer) teaches anything. A fake one teaches nothing however long it stands,
 *   and neither does an offer that nothing speaks for, or an hour without one.
 * - It is used once {@link SETTLED_AFTER} files agreed on it. Until then it starts over at an offer far from it.
 * - After that it moves at most {@link STEP_PER_HOUR} an hour, up or down, so offers raised step by step, or trades that
 *   lift the average for a few hours, barely move it, and a price that dipped for some hours is not forgotten. A lasting
 *   rise of 20 times counts in full after about 7 hours, one of 100 times after about a day.
 * - The hours are the item's own, since a file last taught it: one that sells twice a day follows a real rise as fast as
 *   a busy one, but no single file moves it by more than {@link MAX_HOURS} hours' worth.
 */

/** Further than this from what is known, an offer is no price. The same factor as net worth's rule in market-values.js */
const ABSURD_FACTOR = 10;

/** How many files have to agree before the price is used */
export const SETTLED_AFTER = 6;

const STEP_PER_HOUR = 1.1;

/**
 * The most hours one file can count for: 3.1 times the price. Half a day is how often a slow item sells. A whole day
 * would be 9.8 times, so one fake after a long silence would lift the price by about as much as makes an offer absurd.
 */
const MAX_HOURS = 12;

const above0 = (price) => (price > 0 ? price : 0);

/** Four figures are plenty, and keep a price of 2 able to rise by a tenth */
const short = (price) => Number(price.toPrecision(4));

/**
 * What one item's remembered price becomes after a market file.
 * @param {[number, number, number]|undefined} held - `[price, files that agreed, the hour it was last taught]`, or
 *   undefined when nothing is remembered
 * @param {{ask?: number|null, bid?: number|null, paid?: number|null, value?: number|null}} seen - The file's offers and
 *   its average paid (null when too few traded), and the game's value
 * @param {number} hour - The file's, counted from the epoch
 * @returns {[number, number, number]|undefined} `held` itself when the file teaches nothing
 */
export function nextUsualPrice(held, { ask, bid, paid, value }, hour) {
    const known = Math.max(above0(bid), above0(paid), above0(value));
    if (!(ask > 0) || !known || ask > known * ABSURD_FACTOR || known > ask * ABSURD_FACTOR) return held;
    if (!held) return [short(ask), 1, hour];
    const [price, files, taught = hour - 1] = held;
    if (files < SETTLED_AFTER) {
        const agrees = ask <= price * ABSURD_FACTOR && price <= ask * ABSURD_FACTOR;
        return [short(ask), agrees ? files + 1 : 1, hour];
    }
    const reach = STEP_PER_HOUR ** Math.min(Math.max(hour - taught, 0), MAX_HOURS);
    return [short(Math.min(Math.max(ask, price / reach), price * reach)), files, hour];
}

/**
 * The stored record after a market file.
 *
 * `{at, items: {[itemHrid]: {[level]: [price, files, hour]}}}`, `at` being the file's own time: a file already learned from,
 * by this tab or another, changes nothing.
 * @param {*} record - As stored, or anything else for none
 * @param {Object} marketData - The file's `{[itemHrid]: {[level]: {a, b, p, v}}}`
 * @param {number} at - The file's time, in ms
 * @param {(itemHrid: string, level: number, entry: Object) => {paid: number|null, value: number|null}} knownOf - The
 *   average paid and the game's value
 * @returns {Object} `record` itself when it is as new as the file
 */
export function learnUsualPrices(record, marketData, at, knownOf) {
    const known = Number.isFinite(record?.at) && record.items && typeof record.items === 'object';
    if (known && record.at >= at) return record;
    const hour = Math.round(at / 3_600_000);
    // Items the file leaves out keep their price
    const items = known ? { ...record.items } : {};
    for (const [itemHrid, levels] of Object.entries(marketData || {})) {
        for (const [level, entry] of Object.entries(levels || {})) {
            if (!(entry?.a > 0)) continue;
            const held = items[itemHrid]?.[level];
            const seen = { ask: entry.a, bid: entry.b, ...knownOf(itemHrid, Number(level), entry) };
            const next = nextUsualPrice(held, seen, hour);
            if (next !== held) items[itemHrid] = { ...items[itemHrid], [level]: next };
        }
    }
    return { at, items };
}

/**
 * The remembered price of an item, once enough files agreed on it.
 * @param {Object|null} record - See {@link learnUsualPrices}
 * @param {string} itemHrid - Item HRID
 * @param {number|string} level - Enhancement level
 * @returns {number|null}
 */
export function usualPriceIn(record, itemHrid, level) {
    const [price, files] = record?.items?.[itemHrid]?.[level] || [];
    return price > 0 && files >= SETTLED_AFTER ? price : null;
}
