/**
 * Do extra beacons on a floor pay? The recorded floors, compared by how many beacons they were started with. Pure.
 *
 * What is compared: `gain` on a whole floor of the run ledger (labyrinth-run-floors.js), which is the room and chest
 * loot without the floor exit's reward, less the beacons, shrouds and torches the floor used. Experience and time are
 * not recorded per floor and are not in it.
 *
 * The count compared is `gain.planned`, the beacons placed before the first room was cleared. Beacons added later answer
 * to how the floor went (the Next button adds one when a hidden room blocks the route), so they are part of the outcome:
 * counting them would put the bad floors on the side with more beacons. Their cost is still counted.
 *
 * How the obvious confusions are kept out:
 * - Deeper floors pay more. A floor is only ever compared with the same floor number of another run; a band is the
 *   average of those differences, never of the raw gains.
 * - Later runs have better gear. Each floor with more beacons is paired with the nearest one with fewer, at most
 *   PAIR_DAYS apart, and when nearly every run on one side is newer than those on the other there is no verdict.
 * - Some floors hold more treasure rooms, which is also a reason to place more beacons. Pairs hold the same number.
 * - Better beacons reveal more. Only floors with the beacon tier used most recently are compared.
 * - Luck. The average difference must be larger than its range (see T_STRICT), which counts runs and not floors: the
 *   three floors of one run go well or badly together, so they are one piece of evidence.
 * - Boxes are rare and worth many tokens. While no compared floor has dropped one, the loot seen is not the loot to
 *   expect, so there is no verdict.
 *
 * What is NOT kept out: the opening layout is seen before the first beacon, and a floor that looks hard gets more of
 * them. That pushes the side with more beacons down rather than up, so "worth it" can be said and "not worth it" never is:
 * the answer the other way is only that those floors came out behind, with this reason beside it.
 *
 * Floors the ledger marks partial (failed or abandoned there, joined mid-floor, resumed after a gap) never count: a
 * floor that was cut short did not have the chance to pay. A floor where the beacon stock ran out does count: the loot
 * and the cost are those of the beacons that were placed.
 */

import { distinctRuns } from './labyrinth-run-ledger-math.js';
import { EXIT_ONLY_HRID } from './labyrinth-run-floors.js';
import { LABYRINTH_VALUED_HRIDS } from '../../utils/token-valuation.js';

const TOKEN_HRID = '/items/labyrinth_token';
/** Every room can drop one of these; the item says which kind */
const BOX_PREFIX = '/items/purdoras_box_';

/** Runs each side needs before a verdict */
export const MIN_PAYOFF_RUNS = 8;
/** Furthest apart two paired floors may be */
export const PAIR_DAYS = 14;
/** Floor numbers in a band */
const BAND = 3;
/** Beyond this share of newer-than comparisons, the two sides are really two periods */
const ONE_SIDED = 0.75;

const DAY_MS = 24 * 60 * 60 * 1000;
const SUPPLIES = ['beacon', 'shroud', 'torch'];
/**
 * Two-sided 99.5% t values, from MIN_PAYOFF_RUNS - 1 degrees of freedom up. A 95% range is right for one look at one
 * comparison, and this is read after every run over several bands: simulated with beacons worth nothing, five bands
 * and a look after each of 30 runs, a 95% range said "worth it" at some point for up to 27% of players, this one for
 * at most 3.5%.
 */
const T_STRICT = [
    4.03, 3.83, 3.69, 3.58, 3.5, 3.43, 3.37, 3.33, 3.29, 3.25, 3.22, 3.2, 3.17, 3.15, 3.14, 3.12, 3.1, 3.09, 3.08, 3.07,
    3.06, 3.05, 3.04,
];
/** @param {number} runs - Runs on the shorter side @returns {number} */
const tStrict = (runs) => T_STRICT[runs - MIN_PAYOFF_RUNS] ?? T_STRICT[T_STRICT.length - 1];

const mean = (list) => list.reduce((sum, n) => sum + n, 0) / list.length;
const isCount = (n) => Number.isFinite(n) && n >= 0;

/**
 * The floors that can be compared, and how many whole floors were left out and why.
 * @param {Array<Object>} runs - Ledger records
 * @returns {{rows: Array<Object>, leftOut: {noGain: number, otherTier: number, partial: number}}}
 */
export function payoffFloors(runs) {
    const leftOut = { noGain: 0, otherTier: 0, partial: 0 };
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
            const { gain, spent } = entry;
            // An exit's reward among the rooms' loot says the two were not told apart
            if (!gain?.loot || !isCount(gain.torch) || !isCount(gain.planned) || gain.loot[EXIT_ONLY_HRID]) {
                leftOut.noGain++;
                continue;
            }
            rows.push({
                run: run.key,
                at,
                floor,
                beacons: gain.planned,
                placed: Math.max(entry.beacons || 0, spent?.beacon || 0),
                chests: gain.chests ?? null,
                loot: gain.loot,
                used: { beacon: spent?.beacon || 0, shroud: spent?.shroud || 0, torch: gain.torch },
                hrids: run.itemHrids || {},
            });
        }
    }
    const newest = rows
        .filter((row) => row.placed > 0 && row.hrids.beacon)
        .reduce((best, row) => (!best || row.at > best.at ? row : best), null);
    if (newest) {
        const all = rows.length;
        rows = rows.filter((row) => row.placed === 0 || row.hrids.beacon === newest.hrids.beacon);
        leftOut.otherTier = all - rows.length;
    }
    return { rows, leftOut };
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

/**
 * Variance of the average of `nets`, one per pair. Floors of one run rise and fall together, so a run counts once
 * however many of its floors are compared, on both sides (each pair belongs to a run with more beacons and one with
 * fewer). Never below what the floors' own spread gives over `have` runs, as floors that happen to cancel within a
 * run are no proof of a small range.
 */
function varianceOfMean(nets, pairs, have) {
    const average = mean(nets);
    const off = nets.map((n) => n - average);
    const within = (groupOf) => {
        const sums = new Map();
        pairs.forEach((pair, i) => sums.set(groupOf(pair), (sums.get(groupOf(pair)) || 0) + off[i]));
        const total = [...sums.values()].reduce((sum, n) => sum + n * n, 0);
        return (sums.size / (sums.size - 1)) * (total / nets.length ** 2);
    };
    const more = within(({ more }) => more.run);
    const fewer = within(({ fewer }) => fewer.run);
    const both = within(({ more, fewer }) => `${more.run}|${fewer.run}`);
    const single = off.reduce((sum, n) => sum + n * n, 0) / (nets.length - 1) / have;
    return Math.max(more + fewer - both, more, fewer, single);
}

const spreadOf = (list) => ({ average: mean(list), min: Math.min(...list), max: Math.max(...list) });

/**
 * One band's comparison.
 * @returns {Object} See {@link beaconPayoff}
 */
function judgeBand(rows, { lootPrice, supplyPrice, isLoading }) {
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

    const hasBox = (row) => Object.keys(row.loot).some((hrid) => hrid.startsWith(BOX_PREFIX));
    if (!pairs.some(({ more, fewer }) => hasBox(more) || hasBox(fewer))) return { ...out, status: 'no-boxes' };
    if (!supplyPrice) return { ...out, status: 'no-replacement' };
    if (isLoading?.()) return { ...out, status: 'loading' };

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
    out.margin = tStrict(have) * Math.sqrt(varianceOfMean(nets, pairs, have));

    // An item priced on only part of its contents is worth at least that, so the real difference lies further the
    // way the extra ones go
    const compared = new Set(
        pairs.flatMap(({ more, fewer }) => [...Object.keys(more.loot), ...Object.keys(fewer.loot)])
    );
    const partly = [...compared].filter((hrid) => lootPrice(hrid)?.atLeast);
    out.atLeast = partly.length > 0;
    // As many of it on both sides moves the average nowhere, but where single pairs differ the range is too small
    const turnsAnswer = (hrid) =>
        out.loot[hrid]
            ? out.loot[hrid] > 0 !== out.net > 0
            : pairs.some(({ more, fewer }) => (more.loot[hrid] || 0) !== (fewer.loot[hrid] || 0));

    const newer = newerShare(pairs);
    if (newer > ONE_SIDED || newer < 1 - ONE_SIDED) return { ...out, status: 'one-sided', newer: newer > 0.5 };
    if (Math.abs(out.net) <= out.margin) return { ...out, status: 'spread' };
    if (partly.some(turnsAnswer)) return { ...out, status: 'part-priced' };
    return { ...out, status: out.net > 0 ? 'worth' : 'behind' };
}

/**
 * Compare the recorded floors by the beacons they were started with, in bands of three floor numbers.
 *
 * `status` of a band:
 * - `same`: no floor number in it was ever done with two different counts
 * - `few`: fewer than MIN_PAYOFF_RUNS comparable runs on a side; `need` says how many more of each
 * - `no-boxes`: none of the compared floors dropped a box
 * - `no-replacement`: what replacing the supplies takes is not known (`supplyPrice` is null)
 * - `loading`: the prices are not up yet
 * - `unpriced`: something gained or used has no price (`loot` and `supplies` still say how many)
 * - `one-sided`: nearly all runs of one side are newer (`newer`: the ones with more beacons)
 * - `spread`: the difference is within its own range (`margin`)
 * - `part-priced`: the unknown part of a price could turn the answer around
 * - `worth` / `behind`: more beacons came out ahead, or behind, by more than that range
 *
 * @param {Array<Object>} runs - Ledger records
 * @param {Object} prices
 * @param {function(string): ({value: number, atLeast?: boolean}|null)} prices.lootPrice - What one looted item is worth
 * @param {(function(string): (number|null))|null} prices.supplyPrice - What replacing one torch, shroud or beacon
 *   costs; null when that cannot be known for this character
 * @param {function(): boolean} [prices.isLoading] - Whether `lootPrice` cannot answer yet; asked only when needed
 * @returns {{bands: Array<Object>, leftOut: Object, recorded: number}} Bands with recorded floors only, shallow first;
 *   `recorded` is how many floors could be read at all
 */
export function beaconPayoff(runs, { lootPrice, supplyPrice, isLoading }) {
    const { rows, leftOut } = payoffFloors(runs);
    const groups = new Map();
    for (const row of rows) {
        const band = Math.floor((row.floor - 1) / BAND);
        if (!groups.has(band)) groups.set(band, []);
        groups.get(band).push(row);
    }
    const bands = [...groups]
        .sort(([a], [b]) => a - b)
        .map(([, group]) => judgeBand(group, { lootPrice, supplyPrice, isLoading }));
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
 * @returns {{text: string, tone: 'good'|'dim'}}
 */
export function payoffSentence(band, gold) {
    const lead = `${bandName(band)}: starting with ${plural(band.hi, 'beacon')} instead of ${band.lo}`;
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
    const unknown = {
        'no-boxes':
            "too early to say (none of these floors dropped a Purdora's Box yet, and one box can outweigh all the rest).",
        'no-replacement':
            'no verdict, as an Iron Cow cannot buy torches, shrouds and beacons and what making them costs is not known.',
        loading: 'prices are still loading.',
        unpriced: 'not clear yet (something gained or used has no price).',
    }[band.status];
    if (unknown) return { text: `${lead}, ${over}: ${unknown}`, tone: 'dim' };
    const partly = band.atLeast && band.status !== 'part-priced' ? ' Some of the loot is only partly priced.' : '';
    if (band.status === 'behind') {
        return {
            text:
                `${bandName(band)}: floors started with ${plural(band.hi, 'beacon')} came out about ${gold(-band.net)} ` +
                `behind those with ${band.lo} after supplies, ${over}; harder floors often get more beacons, so this ` +
                `does not show the beacons were wasted.${partly}`,
            tone: 'dim',
        };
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
        spread: `not clear yet (the difference is within luck, ±${gold(band.margin)}).`,
        'part-priced': 'not clear yet (some of the loot is only partly priced).',
        'one-sided':
            `not clear yet (nearly all the ${band.newer ? band.hi : band.lo}-beacon runs are newer, so better ` +
            `gear could explain it; a few more with ${band.newer ? band.lo : band.hi} would tell).`,
    }[band.status];
    return {
        text: `${lead} ${gain} ${cost}, ${over}: ${why}${partly}`,
        tone: band.status === 'worth' ? 'good' : 'dim',
    };
}
