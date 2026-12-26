/**
 * The two "new talismans" belt rows of the Upgrade tab, for a build with no belt whose player holds too few combat
 * talismans to fill one: what they wear and what they cost. The rows themselves are built by
 * `talisman-upgrade-candidates.js` from the plain data this returns.
 *
 * - **Average rolls**: freshly made talismans, every slot filled. A fresh line is drawn by the game data's modifier
 *   weight, never repeating within a talisman, at G1-G3 (`MEASURED_ODDS.freshLineGrades`). The sim gets ONE build
 *   holding each line's expected value: a line carries `share`, the fraction of a copy it is worth, which the engine
 *   multiplies in. Lines add up linearly there, so the build's stats are the exact average of the draws; the gain of
 *   the average build still differs from the average gain of the draws by the curve of the fight (second order), and
 *   the row says it is an average.
 * - **Best set to aim for**: the set the Talisman lines ranking planned.
 *
 * Cost: the belt, the cores to make each talisman with all its lines (market Buy price, as the core advisor prices
 * them) and, for the set, the expected orbs when the orb scale is market priced. Any part without a price makes the
 * whole cost null and names the part: never a partial sum. An Iron Cow buys nothing, so its rows list the parts
 * needed and carry no total.
 */

import { isSpecialModifierDetail } from '../../utils/talisman-bonuses.js';
import { COMBAT_TALISMAN_TYPE, talismanLimits, talismanLines } from '../../utils/talisman-line-sets.js';
import { MEASURED_ODDS, gradeOdds } from '../../utils/talisman-reroll-solver.js';
import { freshCores } from '../../utils/talisman-orb-costs.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { quoteBelt } from '../talismans/talisman-belt-advisor.js';

/**
 * The chance each line type is among a fresh talisman's lines: drawn one after another by weight, without
 * replacement.
 * @param {Array<{hrid: string, weight: number}>} pool - Every line the talisman type can roll
 * @param {number} draws - Lines on the talisman
 * @returns {Map<string, number>} Line hrid to probability
 */
export function lineChances(pool, draws) {
    const rollable = pool.filter((d) => Number(d.weight) > 0);
    // Lines of one weight are interchangeable, so the draw is tracked as how many of each weight are taken
    const weights = [...new Set(rollable.map((d) => Number(d.weight)))];
    const sizes = weights.map((w) => rollable.filter((d) => Number(d.weight) === w).length);
    const memo = new Map();
    const expected = (taken, left) => {
        const key = taken.join(',');
        if (memo.has(key)) return memo.get(key);
        const out = weights.map(() => 0);
        const total = weights.reduce((sum, w, c) => sum + w * (sizes[c] - taken[c]), 0);
        if (left > 0 && total > 0) {
            weights.forEach((w, c) => {
                if (taken[c] >= sizes[c]) return;
                const chance = (w * (sizes[c] - taken[c])) / total;
                const next = [...taken];
                next[c] += 1;
                const rest = expected(next, left - 1);
                for (let i = 0; i < out.length; i++) out[i] += chance * ((i === c ? 1 : 0) + rest[i]);
            });
        }
        memo.set(key, out);
        return out;
    };
    const counts = expected(
        weights.map(() => 0),
        draws
    );
    return new Map(
        rollable.map((d) => {
            const c = weights.indexOf(Number(d.weight));
            return [d.hrid, counts[c] / sizes[c]];
        })
    );
}

/**
 * The belt's talismans as the average of fresh rolls: the same expected lines in every slot. A Special counts once
 * across the set, at its best grade, so it sits in slot 1 alone at the expected value of that best copy.
 * @param {Object} params
 * @param {Array<Object>} params.pool - Combat line details
 * @param {number[]} params.odds - P(grade) of a fresh line, G1 up
 * @param {number} params.lines - Lines per talisman
 * @param {number} params.slots
 * @returns {Array<{slotIndex: number, modifiers: Array<{hrid: string, grade: number, share: number}>}>}
 */
export function averageTalismans({ pool, odds, lines, slots }) {
    const chances = lineChances(pool, lines);
    const talismans = Array.from({ length: slots }, (_, i) => ({ slotIndex: i + 1, modifiers: [] }));
    for (const detail of pool) {
        const p = chances.get(detail.hrid) || 0;
        if (!(p > 0)) continue;
        if (!isSpecialModifierDetail(detail)) {
            for (const talisman of talismans) {
                odds.forEach((chance, g) => {
                    talisman.modifiers.push({ hrid: detail.hrid, grade: g + 1, share: p * chance });
                });
            }
            continue;
        }
        const top = odds.length;
        const best = Number(detail.gradeValues?.[top - 1]);
        if (!best) continue;
        // P(no copy above grade g), over every slot: the expected value of the best copy follows from its steps
        let below = (1 - p) ** slots;
        let cumulative = 0;
        let value = 0;
        for (let g = 0; g < top; g++) {
            cumulative += odds[g];
            const upTo = (1 - p + p * cumulative) ** slots;
            value += (upTo - below) * Number(detail.gradeValues[g] || 0);
            below = upTo;
        }
        talismans[0].modifiers.push({ hrid: detail.hrid, grade: top, share: value / best });
    }
    return talismans;
}

/** @returns {string} An item's name from the game data, else its hrid's tail */
const itemName = (hrid, itemDetailMap) => itemDetailMap?.[hrid]?.name || String(hrid).replace('/items/', '');

/**
 * The cores `count` fresh talismans take, and their market price.
 * @param {Object} info - talismanInfo
 * @param {Object} itemDetailMap
 * @param {number} count - Talismans made
 * @param {number} lines - Lines each gets
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped
 * @returns {{cores: Object<string, number>, coreText: string, coins: number|null, unpriced: string[]}}
 */
export function freshTalismanCores(info, itemDetailMap, count, lines, priceInfo = getItemPriceInfo) {
    const unpriced = [];
    const known = (input) => Boolean(input?.itemHrid) && Number(input?.count) > 0;
    if (!info?.createInputItemHrid) unpriced.push('the core a talisman is made from (not in the game data)');
    for (let line = 2; line <= lines; line++) {
        const input = info?.addModifierInputMap?.[line] ?? info?.addModifierInputMap?.[String(line)];
        if (!known(input)) unpriced.push(`the cores for line ${line} (not in the game data)`);
    }
    const cores = {};
    let coins = 0;
    for (const [hrid, each] of Object.entries(freshCores(info, lines))) {
        cores[hrid] = each * count;
        const unit = quoteBelt(hrid, 0, 'buy', priceInfo);
        if (unit === null) unpriced.push(`${itemName(hrid, itemDetailMap)} (no market listing)`);
        else coins += unit * cores[hrid];
    }
    const coreText = Object.entries(cores)
        .map(([hrid, n]) => `${n} ${itemName(hrid, itemDetailMap)}`)
        .join(', ');
    return { cores, coreText, coins: unpriced.length ? null : coins, unpriced };
}

/** The belt's part of the cost: 0 for one held, null with why when it has no price */
function beltPart(belt) {
    const price = belt?.cost?.price;
    if (Number.isFinite(price) && price >= 0) return { coins: price, unpriced: [] };
    const why = belt?.cost?.kind === 'ironcow' ? 'an Iron Cow cannot buy it' : `none for sale at +${belt?.level || 0}`;
    return { coins: null, unpriced: [`${belt?.label || 'the belt'} (${why})`] };
}

/**
 * One row's data from its parts: the total only when every part has a price.
 * @param {Array<Object>} talismans
 * @param {Array<{coins: number|null, unpriced: string[]}>} parts
 * @param {Object} extra
 * @returns {Object}
 */
function rowData(talismans, parts, extra) {
    const unpriced = parts.flatMap((part) => part.unpriced);
    const cost = parts.some((part) => part.coins === null) ? null : parts.reduce((sum, part) => sum + part.coins, 0);
    return { talismans, cost, unpriced, ...extra };
}

/**
 * The data both rows are built from, as `params.talismanInputs.newTalismans` carries it: plain, so a checkpoint
 * keeps it and a resumed run uses the same talismans.
 * @param {Object} args
 * @param {Object} args.gameData - The run's payload
 * @param {Object} args.belt - The tried belt, `{hrid, level, label, cost}`
 * @param {number} args.slots - The belt's slots
 * @param {Object|null} args.set - The ranking's planned set, null with none to use
 * @param {string} [args.setWhy] - Why there is no set
 * @param {Object|null} [args.solver] - An orb solver (`makeOrbSolver`)
 * @param {Function} [args.priceInfo]
 * @param {boolean} [args.ironCow] - The character cannot buy from the market
 * @returns {Promise<{average: Object|null, aim: Object|null, why: string|null}>}
 */
export async function planNewTalismans({
    gameData,
    belt,
    slots,
    set,
    setWhy,
    solver,
    ironCow = false,
    priceInfo = getItemPriceInfo,
}) {
    const info = gameData?.talismanInfo;
    const details = gameData?.talismanModifierDetailMap;
    const pool = talismanLines(details, COMBAT_TALISMAN_TYPE);
    if (!info || !pool.length || !(slots >= 1)) {
        return { average: null, aim: null, why: 'The talisman game data has not loaded.' };
    }
    const { maxGrade, linesPerTalisman } = talismanLimits(info);
    const odds = gradeOdds(Math.min(maxGrade, MEASURED_ODDS.freshLineGrades.cap));
    const price = (count) => freshTalismanCores(info, gameData.itemDetailMap, count, linesPerTalisman, priceInfo);

    // For an Iron Cow every part is one to gather: named, never priced
    const held = belt?.cost?.kind === 'bag' || belt?.cost?.kind === 'worn';
    const needed = (coreText, extra = []) => [
        { coins: null, unpriced: [...(held ? [] : [belt?.label || 'the belt']), coreText, ...extra] },
    ];
    const made = price(slots);
    const average = rowData(
        averageTalismans({ pool, odds, lines: linesPerTalisman, slots }),
        ironCow ? needed(made.coreText) : [beltPart(belt), made],
        { coreText: made.coreText, cores: made.cores, ironCow }
    );

    const planned = (set?.talismans || []).filter((t) => t?.modifiers?.length).slice(0, slots);
    if (!planned.length) {
        return { average, aim: null, why: setWhy || 'The ranking found no set to aim for.' };
    }
    const cores = price(planned.length);
    let orbs = 0;
    let upperBound = false;
    for (const talisman of planned) {
        // Solved on this solver, so the orb count and the weight it is priced by share one reference orb. Without a
        // solver there is no coin figure, and the ranking's own count is shown
        const cost = solver
            ? await solver.freshCost(
                  COMBAT_TALISMAN_TYPE,
                  talisman.modifiers.map((m) => ({ hrid: m.hrid, minGrade: m.grade }))
              )
            : talisman.cost || null;
        orbs = orbs !== null && Number.isFinite(cost?.orbs) ? orbs + cost.orbs : null;
        upperBound = upperBound || Boolean(cost?.upperBound);
    }
    const weight = solver?.reference?.weight;
    const priced = solver?.scale?.scale === 'market' && Number.isFinite(weight) && weight > 0;
    const orbPart =
        orbs === null
            ? { coins: null, unpriced: ['Reforging Orbs (their count could not be worked out)'] }
            : priced
              ? { coins: orbs * weight, unpriced: [] }
              : { coins: null, unpriced: ['Reforging Orbs (no market price)'] };
    const orbName = solver?.reference?.name || 'Reforging Orbs';
    const orbNeed = orbs === null ? orbName : `about ${Math.round(orbs).toLocaleString('en-US')} ${orbName}`;
    const aim = rowData(
        planned.map((t, i) => ({
            slotIndex: i + 1,
            modifiers: t.modifiers.map((m) => ({ hrid: m.hrid, grade: m.grade })),
        })),
        ironCow ? needed(cores.coreText, [orbNeed]) : [beltPart(belt), cores, orbPart],
        {
            ironCow,
            coreText: cores.coreText,
            cores: cores.cores,
            orbs,
            upperBound,
            referenceName: solver?.reference?.name || null,
        }
    );
    return { average, aim, why: null };
}
