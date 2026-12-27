/**
 * Do extra beacons on a floor pay? The recorded floors, compared by how many beacons were placed. Pure.
 *
 * What is compared: `gain` on a whole floor of the run ledger (labyrinth-run-floors.js), which is the room and chest
 * loot without the floor exit's reward, less the beacons, shrouds and torches the floor used. Experience and time are
 * not recorded per floor and are not in it.
 *
 * How the obvious confusions are kept out:
 * - Deeper floors pay more. A floor is only ever compared with the same floor number of another run; a band is the
 *   average of those differences, never of the raw gains.
 * - Later runs have better gear. Each floor with more beacons is paired with the nearest one with fewer, at most
 *   PAIR_DAYS apart, and when nearly every run on one side is newer than those on the other there is no verdict.
 * - Some floors hold more treasure rooms, which is also a reason to place more beacons. Pairs hold the same number.
 * - Better beacons reveal more. Only floors with the beacon tier used most recently are compared.
 * - Beacons placed after walking failed (`gaveUp`) were a reply to a bad floor, so those floors are left out; as they
 *   are the bad ones of "no beacons", a comparison against none then gets no verdict.
 * - Luck. The average difference must be larger than its 95% range, which counts runs and not floors: the three floors
 *   of one run go well or badly together, so they are one piece of evidence.
 *
 * Floors the ledger marks partial (failed or abandoned there, joined mid-floor, resumed after a gap) never count: a
 * floor that was cut short did not have the chance to pay. A floor where the beacon stock ran out does count: the loot
 * and the cost are those of the beacons that were placed.
 */

import { distinctRuns } from './labyrinth-run-ledger-math.js';
import { LABYRINTH_VALUED_HRIDS } from '../../utils/token-valuation.js';

const TOKEN_HRID = '/items/labyrinth_token';

/** Runs each side needs before a verdict */
export const MIN_PAYOFF_RUNS = 5;
/** Furthest apart two paired floors may be */
export const PAIR_DAYS = 14;
/** Floor numbers in a band */
const BAND = 3;
/** Beyond this share of newer-than comparisons, the two sides are really two periods */
const ONE_SIDED = 0.75;

const DAY_MS = 24 * 60 * 60 * 1000;
const SUPPLIES = ['beacon', 'shroud', 'torch'];
/** Two-sided 95% t values for 1..30 degrees of freedom */
const T95 = [
    12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.2, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.1, 2.09,
    2.09, 2.08, 2.07, 2.07, 2.06, 2.06, 2.06, 2.05, 2.05, 2.05, 2.04,
];

const mean = (list) => list.reduce((sum, n) => sum + n, 0) / list.length;
const isCount = (n) => Number.isFinite(n) && n >= 0;

/**
 * The floors that can be compared, and how many whole floors were left out and why.
 * @param {Array<Object>} runs - Ledger records
 * @returns {{rows: Array<Object>, leftOut: {noGain: number, gaveUp: number, otherTier: number, partial: number},
 *   gaveUpFloors: Set<number>}}
 */
export function payoffFloors(runs) {
    const leftOut = { noGain: 0, gaveUp: 0, otherTier: 0, partial: 0 };
    const gaveUpFloors = new Set();
    let rows = [];
    for (const run of distinctRuns(runs)) {
        const at = Number(run?.endedAt);
        if (!(at > 0) || !run.floors || typeof run.floors !== 'object') continue;
        for (const [key, entry] of Object.entries(run.floors)) {
            const floor = Math.floor(Number(key));
            if (!(floor >= 1) || !entry || typeof entry !== 'object') continue;
            if (entry.partial !== false) {
                leftOut.partial++;
                continue;
            }
            const { gain, spent, beacons } = entry;
            if (!gain?.loot || !isCount(gain.torch) || !isCount(beacons)) {
                leftOut.noGain++;
                continue;
            }
            if (entry.gaveUp === true) {
                leftOut.gaveUp++;
                gaveUpFloors.add(floor);
                continue;
            }
            rows.push({
                run: run.key,
                at,
                floor,
                beacons,
                chests: gain.chests ?? null,
                loot: gain.loot,
                used: { beacon: spent?.beacon || 0, shroud: spent?.shroud || 0, torch: gain.torch },
                hrids: run.itemHrids || {},
            });
        }
    }
    const newest = rows
        .filter((row) => row.beacons > 0 && row.hrids.beacon)
        .reduce((best, row) => (!best || row.at > best.at ? row : best), null);
    if (newest) {
        const all = rows.length;
        rows = rows.filter((row) => row.beacons === 0 || row.hrids.beacon === newest.hrids.beacon);
        leftOut.otherTier = all - rows.length;
    }
    return { rows, leftOut, gaveUpFloors };
}

/**
 * What one looted item is worth after tax, off the expected-value calculator: a token at its best sellable shop line,
 * a box at its expected contents, an Iron Cow's own valuation in both. A box leaves its tokens and seals out while
 * "Include labyrinth tokens" is off, which would make every box part-priced here; the loot is mostly tokens, so they
 * are added back at the same rate as a loose one.
 * @param {string} itemHrid - The item
 * @param {Object|null} calculator - An initialized expected-value calculator
 * @returns {{value: number, atLeast: boolean, estimated: boolean}|null} Null when nothing prices it; `atLeast` when
 *   some contents have no price, `estimated` when a price is a value-map stand-in and not a listing
 */
export function lootPriceFrom(itemHrid, calculator) {
    if (itemHrid === TOKEN_HRID) {
        const token = calculator?.resolveLabyrinthValue?.(itemHrid, null);
        return token?.value > 0 ? { value: token.value, atLeast: false, estimated: token.estimated === true } : null;
    }
    const box = calculator?.calculateExpectedValue?.(itemHrid);
    if (!box) return null;
    let value = box.expectedValue;
    let missing = box.missingCount || 0;
    let estimated = box.isEstimated === true;
    for (const drop of box.drops || []) {
        if (drop.hasPriceData || !LABYRINTH_VALUED_HRIDS.has(drop.itemHrid)) continue;
        const each = calculator.resolveLabyrinthValue?.(drop.itemHrid, null);
        if (!(each?.value > 0)) continue;
        value += each.value * drop.avgCount * drop.dropRate;
        if (each.estimated) estimated = true;
        missing--;
    }
    return value > 0 ? { value, atLeast: missing > 0, estimated } : null;
}

/** Each floor with `hi` beacons beside the nearest unused one with `lo`: same floor, same treasure rooms, near dates */
function pairUp(rows, lo, hi) {
    const candidates = [];
    for (const more of rows) {
        if (more.beacons !== hi) continue;
        for (const fewer of rows) {
            if (fewer.beacons !== lo || fewer.floor !== more.floor || fewer.chests !== more.chests) continue;
            const apart = Math.abs(more.at - fewer.at);
            if (apart <= PAIR_DAYS * DAY_MS) candidates.push({ more, fewer, apart });
        }
    }
    candidates.sort((a, b) => a.apart - b.apart || a.more.at - b.more.at || a.fewer.at - b.fewer.at);
    const taken = new Set();
    return candidates.filter(({ more, fewer }) => {
        if (taken.has(more) || taken.has(fewer)) return false;
        taken.add(more).add(fewer);
        return true;
    });
}

const runCount = (rows) => new Set(rows.map((row) => row.run)).size;

/** The two beacon counts with the most to compare */
function bestPairing(rows) {
    const counts = [...new Set(rows.map((row) => row.beacons))].sort((a, b) => a - b);
    let best = null;
    for (const hi of counts) {
        for (const lo of counts) {
            if (lo >= hi) continue;
            // Two counts never used on one floor number have nothing to say to each other
            if (!rows.some((a) => a.beacons === hi && rows.some((b) => b.beacons === lo && b.floor === a.floor)))
                continue;
            const pairs = pairUp(rows, lo, hi);
            const runs = {
                lo: runCount(pairs.map((pair) => pair.fewer)),
                hi: runCount(pairs.map((pair) => pair.more)),
            };
            const have = Math.min(runs.lo, runs.hi);
            if (!best || have > best.have || (have === best.have && pairs.length > best.pairs.length)) {
                best = { lo, hi, pairs, runs, have };
            }
        }
    }
    return best;
}

/** How often a run with more beacons is newer than one with fewer on the same floor, 0..1 */
function newerShare(pairs) {
    let newer = 0;
    let all = 0;
    for (const { more } of pairs) {
        for (const { fewer } of pairs) {
            if (more.floor !== fewer.floor || more.at === fewer.at) continue;
            all++;
            if (more.at > fewer.at) newer++;
        }
    }
    return all ? newer / all : 0.5;
}

/** Items one floor brought or used, priced; null when any of them has no price */
function worth(items, valueOf) {
    let total = 0;
    for (const [hrid, count] of items) {
        if (!count) continue;
        const value = hrid ? valueOf(hrid) : null;
        if (!Number.isFinite(value) || value < 0) return null;
        total += value * count;
    }
    return total;
}

/** Average difference per item over the pairs, `{key: number}`, zeros left out */
function averageDifference(pairs, itemsOf) {
    const sum = {};
    for (const { more, fewer } of pairs) {
        for (const [key, n] of Object.entries(itemsOf(more))) sum[key] = (sum[key] || 0) + n;
        for (const [key, n] of Object.entries(itemsOf(fewer))) sum[key] = (sum[key] || 0) - n;
    }
    return Object.fromEntries(
        Object.entries(sum)
            .filter(([, n]) => n !== 0)
            .map(([key, n]) => [key, n / pairs.length])
    );
}

const spreadOf = (list) => ({ average: mean(list), min: Math.min(...list), max: Math.max(...list) });

/**
 * One band's comparison.
 * @returns {Object} See {@link beaconPayoff}
 */
function judgeBand(rows, { lootPrice, supplyPrice, gaveUpFloors }) {
    const band = {
        floors: [...new Set(rows.map((row) => row.floor))].sort((a, b) => a - b),
        used: [...new Set(rows.map((row) => row.beacons))]
            .sort((a, b) => a - b)
            .map((beacons) => ({ beacons, runs: runCount(rows.filter((row) => row.beacons === beacons)) })),
    };
    const best = bestPairing(rows);
    if (!best) return { ...band, status: 'same' };
    const { lo, hi, pairs, runs, have } = best;
    const need = { lo: Math.max(0, MIN_PAYOFF_RUNS - runs.lo), hi: Math.max(0, MIN_PAYOFF_RUNS - runs.hi) };
    const out = { ...band, lo, hi, runs, pairs: pairs.length, need };
    if (need.lo || need.hi) return { ...out, status: 'few' };

    out.loot = averageDifference(pairs, (row) => row.loot);
    out.supplies = averageDifference(pairs, (row) => row.used);

    const gainOf = (row) => worth(Object.entries(row.loot), (hrid) => lootPrice(hrid)?.value ?? null);
    const costOf = (row) =>
        worth(
            SUPPLIES.map((kind) => [row.hrids[kind], row.used[kind]]),
            supplyPrice
        );
    const priced = pairs.map(({ more, fewer }) => ({
        gain: [gainOf(more), gainOf(fewer)],
        cost: [costOf(more), costOf(fewer)],
    }));
    if (priced.some(({ gain, cost }) => [...gain, ...cost].includes(null))) return { ...out, status: 'unpriced' };

    out.gains = {
        hi: spreadOf(priced.map(({ gain }) => gain[0])),
        lo: spreadOf(priced.map(({ gain }) => gain[1])),
    };
    out.gain = mean(priced.map(({ gain }) => gain[0] - gain[1]));
    out.cost = mean(priced.map(({ cost }) => cost[0] - cost[1]));
    const nets = priced.map(({ gain, cost }) => gain[0] - gain[1] - (cost[0] - cost[1]));
    out.net = mean(nets);
    const variance = nets.reduce((sum, n) => sum + (n - out.net) ** 2, 0) / (nets.length - 1);
    out.margin = (T95[have - 2] ?? 2) * Math.sqrt(variance / have);

    // An item priced on only part of its contents is worth at least that, so the real difference lies further the
    // way the extra ones go
    const atLeast = Object.entries(out.loot).filter(([hrid]) => lootPrice(hrid)?.atLeast);
    out.atLeast = atLeast.length > 0;

    const newer = newerShare(pairs);
    if (newer > ONE_SIDED || newer < 1 - ONE_SIDED) return { ...out, status: 'one-sided', newer: newer > 0.5 };
    if (lo === 0 && band.floors.some((floor) => gaveUpFloors.has(floor))) return { ...out, status: 'gave-up' };
    if (Math.abs(out.net) <= out.margin) return { ...out, status: 'spread' };
    if (atLeast.some(([, n]) => n > 0 !== out.net > 0)) return { ...out, status: 'part-priced' };
    return { ...out, status: out.net > 0 ? 'worth' : 'not-worth' };
}

/**
 * Compare the recorded floors by beacons used, in bands of three floor numbers.
 *
 * `status` of a band:
 * - `same`: no floor number in it was ever done with two different counts
 * - `few`: fewer than MIN_PAYOFF_RUNS comparable runs on a side; `need` says how many more of each
 * - `unpriced`: something gained or used has no price (`loot` and `supplies` still say how many)
 * - `one-sided`: nearly all runs of one side are newer (`newer`: the ones with more beacons)
 * - `gave-up`: the fewer side is no beacons, and floors where that failed are left out
 * - `spread`: the difference is within its own 95% range (`margin`)
 * - `part-priced`: the unknown part of a price could turn the answer around
 * - `worth` / `not-worth`
 *
 * @param {Array<Object>} runs - Ledger records
 * @param {Object} prices
 * @param {function(string): ({value: number, atLeast?: boolean}|null)} prices.lootPrice - What one looted item is worth
 * @param {function(string): (number|null)} prices.supplyPrice - What one torch, shroud or beacon costs
 * @returns {{bands: Array<Object>, leftOut: Object, recorded: number}} Bands with recorded floors only, shallow first;
 *   `recorded` is how many floors could be read at all
 */
export function beaconPayoff(runs, { lootPrice, supplyPrice }) {
    const { rows, leftOut, gaveUpFloors } = payoffFloors(runs);
    const groups = new Map();
    for (const row of rows) {
        const band = Math.floor((row.floor - 1) / BAND);
        if (!groups.has(band)) groups.set(band, []);
        groups.get(band).push(row);
    }
    const bands = [...groups]
        .sort(([a], [b]) => a - b)
        .map(([, group]) => judgeBand(group, { lootPrice, supplyPrice, gaveUpFloors }));
    return { bands, leftOut, recorded: rows.length };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Floors 11–13", "Floor 7" */
export function bandName({ floors }) {
    const from = floors[0];
    const to = floors[floors.length - 1];
    if (from === to) return `Floor ${from}`;
    return `Floors ${floors.length === to - from + 1 ? `${from}–${to}` : floors.join(', ')}`;
}

/**
 * The one sentence for a band that has two counts to compare.
 * @param {Object} band - From {@link beaconPayoff}
 * @param {function(number): string} gold - Coin formatter
 * @returns {{text: string, tone: 'good'|'bad'|'dim'}}
 */
export function payoffSentence(band, gold) {
    const lead = `${bandName(band)}: ${plural(band.hi, 'beacon')} instead of ${band.lo}`;
    if (band.status === 'few') {
        const missing = [
            [band.need.hi, band.hi],
            [band.need.lo, band.lo],
        ]
            .filter(([n]) => n > 0)
            .map(([n, beacons]) => `${n} more with ${beacons}`);
        return {
            text:
                `${lead}: ${band.runs.hi} and ${band.runs.lo} comparable runs so far, ` +
                `${missing.join(' and ')} needed.`,
            tone: 'dim',
        };
    }
    const over = `over ${band.runs.hi} and ${band.runs.lo} runs`;
    if (band.status === 'unpriced') {
        return { text: `${lead}, ${over}: not clear yet (something gained or used has no price).`, tone: 'dim' };
    }
    const gain =
        band.gain < 0 ? `brought about ${gold(-band.gain)} less a floor` : `gained about +${gold(band.gain)} a floor`;
    const cost =
        band.cost > 0
            ? `for ${gold(band.cost)} more in supplies`
            : band.cost < 0
              ? `and used ${gold(-band.cost)} less in supplies`
              : 'for the same supplies';
    const why = {
        worth: 'worth it.',
        'not-worth': 'not worth it.',
        spread: `not clear yet (the difference is within luck, ±${gold(band.margin)}).`,
        'part-priced': 'not clear yet (some of the loot is only partly priced).',
        'gave-up': 'not clear yet (floors where walking without beacons failed are left out, which flatters 0).',
        'one-sided':
            `not clear yet (nearly all the ${band.newer ? band.hi : band.lo}-beacon runs are newer, so better ` +
            `gear could explain it; a few more with ${band.newer ? band.lo : band.hi} would tell).`,
    }[band.status];
    return {
        text:
            `${lead} ${gain} ${cost}, ${over}: ${why}` +
            (band.atLeast && band.status !== 'part-priced' ? ' Some of the loot is only partly priced.' : ''),
        tone: band.status === 'worth' ? 'good' : band.status === 'not-worth' ? 'bad' : 'dim',
    };
}
