/**
 * Prediction calibration arithmetic
 *
 * The profit calculators say what an action is worth per hour. The loot log says
 * what it actually paid. Nobody compares the two, so a calculator that has been
 * quietly wrong about an action for a week reads exactly like one that is right
 * — the number is confident either way.
 *
 * This module is the comparison, and only the comparison: it takes recorded
 * prediction/actual pairs and reduces them to a deviation per action type, plus
 * a flag when the gap is not noise. Nothing here reads storage, prices, or the
 * page, so every rule below is testable on plain numbers.
 *
 * ## The median is shown, the totals decide
 *
 * The median of the per-run deviations says what a typical run did, and one
 * lucky run cannot move it. It is no verdict: where much of an action's value is
 * a rare drop, most runs miss it and an exact calculator's median reads low.
 * Whether a forecast is off is judged on pooled totals against what luck can
 * explain, from the action's own drop table (`calibrationVerdict`).
 */

import { serverNow, localTimeOf } from '../../core/server-clock.js';

/** A gap this large, held across enough runs, is worth pointing at */
export const DEFAULT_GAP_PERCENT = 15;

/** Below this many runs a "persistent" gap is just a run of bad luck */
export const DEFAULT_MIN_SAMPLES = 5;

/**
 * What a pair's run paid, priced on the sides its forecast was.
 *
 * `actualOnSides` is the run on the forecast's own Buy and Sell sides; a pair
 * written before that field existed carries only `actual`, the run at the ask
 * on both sides, and is read as it was recorded. Combat, enhancement and
 * alchemy pairs carry only `actual` too.
 *
 * @param {Object} record - A pair
 * @returns {number|undefined} The figure the forecast is measured against
 */
export function actualOf(record) {
    return Number.isFinite(record?.actualOnSides) ? record.actualOnSides : record?.actual;
}

/**
 * How far the actual came out from the prediction, as a percentage.
 *
 * Signed the way a player reads it: negative means the action paid less than
 * the calculator promised.
 *
 * @param {number} predicted - Predicted profit per hour
 * @param {number} actual - Observed profit per hour
 * @returns {number|null} Percentage, or null when there is nothing to divide by
 */
export function deviationPercent(predicted, actual) {
    if (!Number.isFinite(predicted) || !Number.isFinite(actual)) return null;
    // A prediction of zero has no scale to be wrong against
    if (Math.abs(predicted) < 1) return null;
    return ((actual - predicted) / Math.abs(predicted)) * 100;
}

/**
 * The middle value, which is what a typical run did.
 * @param {number[]} values - Numbers, in any order
 * @returns {number|null} The median, or null when there is nothing
 */
export function median(values) {
    const sorted = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * The arithmetic mean.
 * @param {number[]} values - Numbers
 * @returns {number|null} The mean, or null when there is nothing
 */
export function mean(values) {
    const usable = (values || []).filter((v) => Number.isFinite(v));
    if (!usable.length) return null;
    return usable.reduce((sum, v) => sum + v, 0) / usable.length;
}

/** Inside this the forecast counts as on target; a gap has to be larger to be called */
export const ON_TARGET_PERCENT = 5;

/** A clean bill needs luck narrowed to this */
const ON_TARGET_ALLOWANCE_PERCENT = 10;

/** ln(2 / 0.2). The bound is loose, so an exact forecast is called far less often than this one in five */
const LUCK_LOG = Math.log(10);

/**
 * Whether the runs' totals differ from the forecasts' by more than luck explains.
 *
 * The coins the runs paid are pooled against the coins forecast for the same hours. The allowance is
 * Bernstein's bound on that sum, which holds however skewed the drops are: it needs only the summed
 * variance and the largest single drop. A pair whose luck cannot be told (`noiseOf` returns null) is left
 * out, never counted as certain.
 *
 * @param {Array<Object>} records - Pairs carrying `predicted`, `actual` and `durationSec`
 * @param {Object} [options]
 * @param {(record: Object) => ({variance: number, maxValue: number}|null)} [options.noiseOf]
 * @param {number} [options.minSamples] - Runs with a known spread needed before anything is said
 * @returns {{state: 'off'|'on_target'|'unclear', deviation: number|null, allowance: number|null, rated: number}}
 */
export function calibrationVerdict(records, { noiseOf = null, minSamples = DEFAULT_MIN_SAMPLES } = {}) {
    let predicted = 0;
    let gap = 0;
    let variance = 0;
    let maxValue = 0;
    let rated = 0;
    for (const record of records || []) {
        const hours = Number(record?.durationSec) / 3600;
        const actual = actualOf(record);
        if (!(hours > 0) || !Number.isFinite(record.predicted) || !Number.isFinite(actual)) continue;
        const noise = noiseOf?.(record);
        if (!noise) continue;
        rated += 1;
        predicted += record.predicted * hours;
        gap += (actual - record.predicted) * hours;
        variance += noise.variance;
        maxValue = Math.max(maxValue, noise.maxValue);
    }
    if (rated < minSamples || Math.abs(predicted) < 1) {
        return { state: 'unclear', deviation: null, allowance: null, rated };
    }

    const jump = (maxValue * LUCK_LOG) / 3;
    const allowance = ((jump + Math.sqrt(jump * jump + 2 * variance * LUCK_LOG)) / Math.abs(predicted)) * 100;
    const deviation = (gap / Math.abs(predicted)) * 100;
    let state = 'unclear';
    if (Math.abs(deviation) > allowance && Math.abs(deviation) >= ON_TARGET_PERCENT) state = 'off';
    else if (allowance <= ON_TARGET_ALLOWANCE_PERCENT && Math.abs(deviation) < ON_TARGET_PERCENT) state = 'on_target';
    return { state, deviation, allowance, rated };
}

/**
 * Reduce one action type's records to a single verdict.
 * @param {string} actionType - What the records are about
 * @param {Array<Object>} records - Records for that type
 * @param {{minSamples: number, gapPercent: number}} rules - When a gap counts
 * @returns {Object} A group summary
 */
function summarizeGroup(actionType, records, { minSamples, noiseOf }) {
    const deviations = records.map((r) => deviationPercent(r.predicted, actualOf(r))).filter((d) => d !== null);
    const medianDeviation = median(deviations);
    const samples = records.length;
    const verdict = calibrationVerdict(records, { noiseOf, minSamples });
    const flagged = verdict.state === 'off';

    return {
        actionType,
        samples,
        rated: deviations.length,
        predictedMean: mean(records.map((r) => r.predicted)),
        actualMean: mean(records.map((r) => actualOf(r))),
        medianDeviation,
        verdict,
        flagged,
        // Which way the calculator is wrong, in the words a player would use; only where luck does not explain it
        direction: !flagged ? null : verdict.deviation < 0 ? 'optimistic' : 'pessimistic',
        lastAt: records.reduce((latest, r) => (r.t > latest ? r.t : latest), 0),
    };
}

/**
 * Predicted against actual, per action type and overall.
 *
 * @param {Array<Object>} records - `{actionType, predicted, actual, t}` pairs
 * @param {Object} [options] - Rules
 * @param {number} [options.minSamples] - Runs needed before a gap is called persistent
 * @param {number} [options.gapPercent] - How large a median gap has to be
 * @param {number} [options.now] - Clock, for windowing
 * @param {number} [options.windowMs] - Only consider records this recent
 * @returns {{overall: Object, groups: Array<Object>, flagged: Array<Object>}}
 */
export function summarizeCalibration(records, options = {}) {
    const { minSamples = DEFAULT_MIN_SAMPLES, noiseOf = null, now = serverNow(), windowMs = null } = options;

    const usable = (records || []).filter(
        (r) =>
            r &&
            Number.isFinite(r.predicted) &&
            Number.isFinite(actualOf(r)) &&
            (windowMs === null || now - (r.t || 0) <= windowMs)
    );

    const byType = new Map();
    for (const record of usable) {
        const type = record.actionType || 'unknown';
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push(record);
    }

    const groups = [...byType.entries()]
        .map(([type, group]) => summarizeGroup(type, group, { minSamples, noiseOf }))
        .sort((a, b) => Math.abs(b.medianDeviation ?? 0) - Math.abs(a.medianDeviation ?? 0));

    return {
        overall: summarizeGroup('all', usable, { minSamples, noiseOf }),
        groups,
        flagged: groups.filter((group) => group.flagged),
    };
}

/**
 * A deviation as a reader sees it, for the sentences built below.
 * @param {number|null} percent - A deviation
 * @returns {string} e.g. `-31%`
 */
function pct(percent) {
    return percent === null ? '—' : `${percent >= 0 ? '+' : ''}${percent.toFixed(1)}%`;
}

/**
 * XP against gold, on the pairs that carry both.
 *
 * A combat pair records two rates, not one: the coins the fight paid and the
 * experience it gave. Only the coins were ever read, and that pooling loses the
 * one distinction worth having. Experience per hour is very nearly the kill
 * rate — the game pays it per kill, not per drop — so an XP rate that lands
 * where the sim said while the gold rate does not means the sim is killing
 * things at the right speed and the gap lives entirely in what those kills are
 * worth: drop tables, or the prices the drops are valued at. Both rates off the
 * same way is the other finding: the sim is wrong about the fight.
 *
 * Both medians are taken over the SAME pairs. A gold median pooled over every
 * record and an XP median over the subset that carries XP are two different
 * samples, and comparing them would let a difference in which runs were
 * measured masquerade as a difference between XP and gold.
 *
 * @param {Array<Object>} records - `{predicted, actual, predictedXpPerHour, actualXpPerHour}` pairs
 * @param {Object} [options] - Rules
 * @param {number} [options.minSamples] - Pairs needed before the split is called
 * @param {number} [options.gapPercent] - How large a median gap has to be to count as off
 * @returns {{rated: number, withoutXp: number, xpDeviation: number|null, goldDeviation: number|null,
 *   verdict: string, text: string, detail: string}}
 */
export function xpGoldSplit(records, options = {}) {
    const { minSamples = DEFAULT_MIN_SAMPLES, gapPercent = DEFAULT_GAP_PERCENT, noiseOf = null } = options;

    const usable = (records || []).filter((r) => r && Number.isFinite(r.predicted) && Number.isFinite(actualOf(r)));
    const paired = [];
    const pairedRecords = [];
    let withoutXp = 0;
    for (const record of usable) {
        const xp = deviationPercent(record.predictedXpPerHour, record.actualXpPerHour);
        // A record written before the XP fields existed, or one whose session
        // reported no experience, is not a zero-XP run — it is a run that
        // cannot answer this question, and it is counted rather than folded in
        if (xp === null) {
            withoutXp += 1;
            continue;
        }
        const gold = deviationPercent(record.predicted, actualOf(record));
        if (gold === null) continue;
        paired.push({ xp, gold });
        pairedRecords.push(record);
    }

    const xpDeviation = median(paired.map((p) => p.xp));
    const goldDeviation = median(paired.map((p) => p.gold));
    const rated = paired.length;
    const numbers = `XP ${pct(xpDeviation)} against gold ${pct(goldDeviation)} over ${rated} paired run${rated === 1 ? '' : 's'}`;

    if (rated < minSamples || xpDeviation === null || goldDeviation === null) {
        return {
            rated,
            withoutXp,
            xpDeviation,
            goldDeviation,
            verdict: 'insufficient',
            text: 'Too few XP pairs to call',
            detail:
                `${rated} of the ${minSamples} paired runs this needs carry an XP rate` +
                (withoutXp ? ` (${withoutXp} recorded without one)` : '') +
                '. Below that a split is one run’s luck wearing a verdict’s clothes.',
        };
    }

    const xpOff = Math.abs(xpDeviation) >= gapPercent;
    // Gold is paid in drops, so its gap is only a gap when luck does not explain it. XP has no such luck
    const gold = calibrationVerdict(pairedRecords, { noiseOf, minSamples });
    if (gold.state === 'unclear') {
        // No luck figure at all (combat) is no verdict, which more runs would not change
        const unjudged = gold.rated === 0;
        const xpText = xpOff ? 'XP off' : 'XP on target';
        return {
            rated,
            withoutXp,
            xpDeviation,
            goldDeviation,
            verdict: xpOff ? 'xp_off_gold_unknown' : 'gold_unknown',
            text: unjudged ? xpText : `${xpText}; gold: not enough runs to tell`,
            detail:
                `${numbers}. Experience is paid per kill, so its gap is the fight.` +
                (unjudged ? '' : ' How much of the gold gap is luck cannot be told from these runs.'),
        };
    }
    const goldOff = gold.state === 'off' && Math.abs(goldDeviation) >= gapPercent;
    const sameWay = Math.sign(xpDeviation) === Math.sign(goldDeviation);

    if (!xpOff && goldOff) {
        return {
            rated,
            withoutXp,
            xpDeviation,
            goldDeviation,
            verdict: 'drops_or_prices',
            text: 'Kill rate is right — the gap is drops or prices',
            detail: `${numbers}. Experience is paid per kill, so an XP rate inside ${gapPercent}% says the sim kills at the speed it promised. What those kills are worth is where the coins went missing: the drop table, or the prices the drops are valued at.`,
        };
    }

    if (xpOff && goldOff && sameWay) {
        return {
            rated,
            withoutXp,
            xpDeviation,
            goldDeviation,
            verdict: 'fight_model',
            text: 'The sim mis-models the fight itself',
            detail: `${numbers}. Both rates miss the same way, and XP does not depend on drops or prices — what is left is the fight: kill speed, and therefore the sim’s model of it.`,
        };
    }

    if (xpOff && goldOff) {
        return {
            rated,
            withoutXp,
            xpDeviation,
            goldDeviation,
            verdict: 'opposed',
            text: 'XP and gold miss opposite ways',
            detail: `${numbers}. The kill rate is off in one direction and the coins in the other, so neither explains the other: two errors, not one.`,
        };
    }

    if (xpOff) {
        return {
            rated,
            withoutXp,
            xpDeviation,
            goldDeviation,
            verdict: 'xp_only',
            text: 'XP off, gold on target',
            detail: `${numbers}. The kill rate misses while the coins land, which means the drop value is absorbing a fight the sim gets wrong rather than the fight being right.`,
        };
    }

    return {
        rated,
        withoutXp,
        xpDeviation,
        goldDeviation,
        verdict: 'aligned',
        text: 'Both within noise',
        detail: `${numbers}. Neither rate is off by ${gapPercent}% or more; there is nothing here to explain.`,
    };
}

/**
 * The median split by whether the pair's gear matched the forecast's.
 *
 * The combat card already counts how many pairs were played in gear the sim
 * never saw — and then pools them into one median anyway, which is the whole
 * problem. A sim that is right about the loadout it simulated and measured
 * against a different one reads exactly like a sim that is wrong. Splitting the
 * median by that flag is what tells those apart, and the split only speaks when
 * both cohorts are large enough to.
 *
 * `null` gear-match is its own bucket rather than being folded into either.
 * "We could not tell whether the gear matched" is not "the gear differed", and
 * a pair recorded before the flag existed must not be made to testify.
 *
 * @param {Array<Object>} records - Combat pairs carrying `fingerprintMatch`
 * @param {Object} [options] - Rules
 * @param {number} [options.minSamples] - Pairs needed *per cohort* before the split is called
 * @param {number} [options.gapPercent] - How large a median gap has to be to count as off
 * @returns {{matched: Object, mismatched: Object, unsigned: Object, verdict: string,
 *   figures: string, text: string, detail: string}}
 */
export function cohortSplit(records, options = {}) {
    const { minSamples = DEFAULT_MIN_SAMPLES, gapPercent = DEFAULT_GAP_PERCENT, noiseOf = null } = options;

    /**
     * One cohort's median, over the pairs that have a deviation at all.
     * @param {Array<Object>} group - Records in the cohort
     * @returns {{rated: number, medianDeviation: number|null}}
     */
    const cohort = (group) => {
        const deviations = group.map((r) => deviationPercent(r.predicted, actualOf(r))).filter((d) => d !== null);
        const verdict = calibrationVerdict(group, { noiseOf, minSamples });
        return { rated: deviations.length, medianDeviation: median(deviations), verdict };
    };

    const usable = (records || []).filter((r) => r);
    const matched = cohort(usable.filter((r) => r.fingerprintMatch === true));
    const mismatched = cohort(usable.filter((r) => r.fingerprintMatch === false));
    const unsigned = cohort(usable.filter((r) => r.fingerprintMatch !== true && r.fingerprintMatch !== false));

    const figures = `matched ${pct(matched.medianDeviation)} (${matched.rated}) · mismatched ${pct(mismatched.medianDeviation)} (${mismatched.rated})`;
    const result = { matched, mismatched, unsigned, figures };

    // Before the sample floor: with no luck figure at all (combat), more runs would not bring a verdict
    if (matched.rated + mismatched.rated > 0 && !matched.verdict.rated && !mismatched.verdict.rated) {
        return { ...result, verdict: 'unjudged', text: '', detail: '' };
    }

    if (matched.rated < minSamples || mismatched.rated < minSamples) {
        // Names the side that is SHORT, which is the side this branch was
        // entered for. The clause has to carry its own verb: "and the
        // different-gear cohort has that many" reads as the opposite of the
        // condition that produced the refusal, and sends the reader to play
        // more runs in the cohort that was already full.
        const thin =
            matched.rated < minSamples && mismatched.rated < minSamples
                ? 'neither cohort has that many'
                : matched.rated < minSamples
                  ? 'the matched-gear cohort does not have them'
                  : 'the different-gear cohort does not have them';
        return {
            ...result,
            verdict: 'insufficient',
            text: 'Too few per cohort to call',
            detail: `${figures}. ${minSamples} pairs are needed on each side and ${thin}, so the pooled median stands unexplained rather than being split on a handful of runs.`,
        };
    }

    if (matched.verdict.state === 'unclear' || mismatched.verdict.state === 'unclear') {
        return {
            ...result,
            verdict: 'insufficient',
            text: 'Not enough runs to tell',
            detail: `${figures}. How much of each cohort's gap is luck cannot be told from these runs.`,
        };
    }

    const matchedOff = matched.verdict.state === 'off' && Math.abs(matched.medianDeviation) >= gapPercent;
    const mismatchedOff = mismatched.verdict.state === 'off' && Math.abs(mismatched.medianDeviation) >= gapPercent;
    const separation = Math.abs(matched.medianDeviation - mismatched.medianDeviation);

    if (!matchedOff && mismatchedOff) {
        return {
            ...result,
            verdict: 'mismatch_explains',
            text: 'the sim is right — the gap is the gear it never saw',
            detail: 'Pairs played in the loadout the sim simulated land inside the band; the ones played in different gear are what drag the pooled median. Re-run the sim on your current gear before reading anything into the pooled figure.',
        };
    }

    if (matchedOff && !mismatchedOff) {
        return {
            ...result,
            verdict: 'matched_off',
            text: 'the sim misses on the gear it simulated',
            detail: 'The cohort the sim actually simulated is the one that misses, while the different-gear pairs land inside the band. The gear mismatch is not the explanation — the forecast is.',
        };
    }

    if (matchedOff && mismatchedOff && separation < gapPercent) {
        return {
            ...result,
            verdict: 'sim_off',
            text: 'both cohorts miss alike — not the gear',
            detail: `Matched and mismatched pairs are off by within ${gapPercent}% of each other, so the gear the pairs were played in does not sort them. Whatever is wrong is wrong for both.`,
        };
    }

    if (!matchedOff && !mismatchedOff) {
        return {
            ...result,
            verdict: 'both_clean',
            text: 'neither cohort is off',
            detail: 'Both sides land inside the band, so there is no pooled gap for the gear flag to explain.',
        };
    }

    return {
        ...result,
        verdict: 'split',
        text: 'the cohorts disagree, and not about the gear',
        detail: `Both cohorts are off by ${gapPercent}% or more but ${separation.toFixed(1)} points apart, and not in a way that names one cause. Two findings, not one.`,
    };
}

/**
 * One skill's median, broken out by the action that earned it.
 *
 * A skill group pools every action under it, and a skill is not a thing the
 * calculator has an opinion about — actions are. Milking is six animals with six
 * drop tables and six prices, so a group median of -20% can mean "every cow is
 * off by a fifth" or "five are exact and one is catastrophic", and those are
 * different bugs with different fixes. The records have carried `actionHrid`
 * since the first pair was written; only `actionType` was ever read.
 *
 * Each action is gated on its own count, not the group's. An action with three
 * runs inside a group of forty is still three runs, and the whole reason the
 * group median is trustworthy — enough runs agreeing — is exactly what that
 * action does not have.
 *
 * @param {Array<Object>} records - Records for ONE group, carrying `actionHrid`
 * @param {Object} [options] - Rules
 * @param {number} [options.minSamples] - Runs needed *per action* before its figure is shown
 * @param {number} [options.gapPercent] - How large a median gap has to be to count as off
 * @returns {{actions: Array<Object>, decided: number, thin: number, unattributed: number}}
 *   Actions worst first, the refused ones after them
 */
export function actionSplit(records, options = {}) {
    const { minSamples = DEFAULT_MIN_SAMPLES, noiseOf = null } = options;

    const byAction = new Map();
    let unattributed = 0;
    for (const record of records || []) {
        if (!record) continue;
        // A pair with no action recorded cannot be attributed to one. Counted
        // rather than swept into an "unknown" row that would then be read as a
        // real action with a real verdict.
        if (!record.actionHrid) {
            unattributed += 1;
            continue;
        }
        if (!byAction.has(record.actionHrid)) byAction.set(record.actionHrid, []);
        byAction.get(record.actionHrid).push(record);
    }

    const actions = [...byAction.entries()].map(([actionHrid, group]) => {
        const deviations = group.map((r) => deviationPercent(r.predicted, actualOf(r))).filter((d) => d !== null);
        const rated = deviations.length;
        const decided = rated >= minSamples;
        // Below the bar the figure is withheld rather than shown greyed out: a
        // number on screen is read as a finding whatever color it is drawn in
        const medianDeviation = decided ? median(deviations) : null;
        const verdict = calibrationVerdict(group, { noiseOf, minSamples });
        return {
            verdict,
            actionHrid,
            samples: group.length,
            rated,
            decided,
            medianDeviation,
            flagged: verdict.state === 'off',
            text: decided ? pct(medianDeviation) : 'too few to call',
            lastAt: group.reduce((latest, r) => (r.t > latest ? r.t : latest), 0),
        };
    });

    // Decided actions first, worst gap at the top; the refused ones keep their
    // place below in run order so a thin action that is filling up is visible
    actions.sort((a, b) => {
        if (a.decided !== b.decided) return a.decided ? -1 : 1;
        if (a.decided) return Math.abs(b.medianDeviation ?? 0) - Math.abs(a.medianDeviation ?? 0);
        return b.rated - a.rated;
    });

    return {
        actions,
        decided: actions.filter((action) => action.decided).length,
        thin: actions.filter((action) => !action.decided).length,
        unattributed,
    };
}

/**
 * A version string as something that can be ordered.
 *
 * The stamps are the userscript's `@version`, which is semver-ish but not
 * guaranteed: a build run outside the sandbox stamps `null`, and a hand-edited
 * header can stamp anything. Only dot-separated digits are ordered; everything
 * else — null, empty, `dev`, a date — is unorderable and belongs in the one
 * bucket that makes no claim about where it sits in the sequence.
 *
 * @param {string|null} version - A `v` stamp
 * @returns {number[]|null} Numeric parts, or null when it cannot be ordered
 */
function parseVersion(version) {
    if (typeof version !== 'string') return null;
    const trimmed = version.trim();
    if (!/^\d+(\.\d+)*$/.test(trimmed)) return null;
    return trimmed.split('.').map(Number);
}

/**
 * Which of two parsed versions came first.
 * @param {number[]} a - Parsed parts
 * @param {number[]} b - Parsed parts
 * @returns {number} Negative when `a` is older
 */
function compareParsed(a, b) {
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
        const left = a[index] ?? 0;
        const right = b[index] ?? 0;
        if (left !== right) return left - right;
    }
    return 0;
}

/** The bucket every unorderable stamp shares */
export const OLDER_COHORT = 'older';

/**
 * The median deviation per script version, oldest release first.
 *
 * Every pair has carried the version that forecast it since the stamp was
 * added, and the panel does nothing with it but count the odd ones out as a
 * caveat. That caveat is the interesting measurement wearing a warning's
 * clothes: if a release changed a calculator, the cohort written after it is
 * the direct answer to "did that change help", and pooling the cohorts is
 * exactly what hides it.
 *
 * Three things this deliberately does not do:
 *
 * - It does not pool thin cohorts into their neighbours. A version that saw
 *   four runs saw four runs; borrowing the next version's pairs to reach the
 *   bar would be reporting a figure about a build that was not measured.
 * - It does not order the unstampable. A pair with no version, or one whose
 *   stamp is not dot-separated digits, goes in `older` — a bucket that sits
 *   first because that is where legacy pairs are, and that says so rather than
 *   pretending to a position in the sequence.
 * - It does not claim a release caused anything. A version boundary is a
 *   calendar boundary: the market, the player's gear and the player's zone all
 *   moved across it too. Every sentence below says a move happened **at** a
 *   boundary, never because of one.
 *
 * The ledger keeps a fixed number of pairs, so an old cohort shrinks as new
 * pairs are written and eventually vanishes entirely. `rated` is therefore
 * "pairs still held", not "pairs ever recorded", and the caller is expected to
 * print it beside every figure.
 *
 * @param {Array<Object>} records - Records for ONE group, carrying `v`
 * @param {Object} [options] - Rules
 * @param {number} [options.minSamples] - Pairs needed *per cohort* before its figure is shown
 * @param {number} [options.gapPercent] - How large a median gap has to be to count as a move
 * @returns {{cohorts: Array<Object>, decided: number, thin: number, movement: Object}}
 *   Cohorts oldest first
 */
export function versionSplit(records, options = {}) {
    const { minSamples = DEFAULT_MIN_SAMPLES, gapPercent = DEFAULT_GAP_PERCENT, noiseOf = null } = options;

    const byVersion = new Map();
    for (const record of records || []) {
        if (!record) continue;
        const parsed = parseVersion(record.v);
        const key = parsed === null ? OLDER_COHORT : record.v.trim();
        if (!byVersion.has(key)) byVersion.set(key, { parsed, group: [] });
        byVersion.get(key).group.push(record);
    }

    const cohorts = [...byVersion.entries()]
        .sort(([, a], [, b]) => {
            // The unorderable bucket leads: it is where the pairs written before
            // stamping existed live, and they are the oldest pairs there are
            if (a.parsed === null) return b.parsed === null ? 0 : -1;
            if (b.parsed === null) return 1;
            return compareParsed(a.parsed, b.parsed);
        })
        .map(([version, { group }]) => {
            const deviations = group.map((r) => deviationPercent(r.predicted, actualOf(r))).filter((d) => d !== null);
            const rated = deviations.length;
            const decided = rated >= minSamples;
            // Bid-priced against the same forecast, over the pairs that carry a
            // bid figure — a different sample from the ask one, and counted
            // separately so the two are never silently compared across
            // different sets of runs
            const bidDeviations = group
                .map((r) => deviationPercent(r.predicted, r.actualBid))
                .filter((d) => d !== null);
            const bidRated = bidDeviations.length;
            // The ask series beside it: the same runs at the ask on both sides, which is what
            // `actual` has always held, whatever sides the headline median was priced on
            const askDeviations = group.map((r) => deviationPercent(r.predicted, r.actual)).filter((d) => d !== null);
            // The Buy/Sell sides the cohort's forecasts were priced on: one mode, 'unknown' for pairs recorded before
            // the mode was stored, or 'mixed' when the cohort holds more than one
            const modes = new Set(group.map((r) => (typeof r.pricingMode === 'string' ? r.pricingMode : 'unknown')));
            const pricingMode = modes.size === 1 ? [...modes][0] : 'mixed';
            return {
                version,
                unordered: version === OLDER_COHORT,
                samples: group.length,
                rated,
                decided,
                verdict: calibrationVerdict(group, { noiseOf, minSamples }),
                // Withheld rather than greyed out below the bar: a number on
                // screen is read as a finding whatever color it is drawn in
                medianDeviation: decided ? median(deviations) : null,
                bidRated,
                bidDeviation: bidRated >= minSamples ? median(bidDeviations) : null,
                askDeviation: askDeviations.length >= minSamples ? median(askDeviations) : null,
                text: decided ? pct(median(deviations)) : 'too few to call',
                lastAt: group.reduce((latest, r) => (r.t > latest ? r.t : latest), 0),
                pricingMode,
            };
        });

    return {
        cohorts,
        decided: cohorts.filter((cohort) => cohort.decided).length,
        thin: cohorts.filter((cohort) => !cohort.decided).length,
        movement: cohortMovement(cohorts, { gapPercent }),
    };
}

/**
 * Whether a group mixes pairs read at the ask with pairs read on the player's own Buy and Sell sides.
 *
 * Pairs recorded before `actualOnSides` existed measured the run at the ask on both sides; later pairs
 * measure it on the forecast's sides. Side by side in the per-version fold, that change shows as a step at
 * the release that made it, which is the pricing changing and not the forecast. A group with no sided pair
 * at all (combat, or nothing recorded since) has nothing to compare it with.
 *
 * @param {Array<Object>} records - Records for ONE group
 * @returns {boolean} True when some pairs carry `actualOnSides` and some rated pairs do not
 */
export function mixesAskEraPairs(records) {
    let sided = false;
    let askEra = false;
    for (const record of records || []) {
        if (!record) continue;
        if (Number.isFinite(record.actualOnSides)) sided = true;
        else if (Number.isFinite(record.actual)) askEra = true;
    }
    return sided && askEra;
}

/**
 * What moved between the oldest and newest cohorts that can speak — and whether
 * the goods' worth or the ask-bid spread is the thing that moved.
 *
 * Each cohort holds the same runs priced twice: `actual` at the ask, which is
 * what a listing eventually fetches, and `actualBid` at the bid, which is what
 * it fetches this second. The two shifts are read as one move of the middle of
 * the two series (the goods being worth different coins) and one change in the
 * gap between them (the spread), and both are said when both moved. A move of
 * the middle is only claimed when it exceeds what the two cohorts' luck explains.
 *
 * So the two end cohorts must have been forecast under one pricing mode: a mode
 * change moves the forecast, and both series with it, which would read as the
 * market moving. Ends recorded under different modes (pairs from before the
 * mode was stored count as their own, unknown mode; a cohort holding two modes
 * matches nothing) cannot tell what moved.
 *
 * Only decidable when the two end cohorts both clear the bar on *both* series.
 * A bid figure missing from either end is a pair recorded before `actualBid`
 * existed, and it is refused rather than read as an unchanged spread.
 *
 * @param {Array<Object>} cohorts - From {@link versionSplit}, oldest first
 * @param {Object} [options] - Rules
 * @param {number} [options.gapPercent] - How large a shift has to be to count as a move
 * @returns {{decidable: boolean, verdict: string, text: string, from: string|null, to: string|null,
 *   askMove: number|null, bidMove: number|null}}
 */
function cohortMovement(cohorts, { gapPercent = DEFAULT_GAP_PERCENT } = {}) {
    const speaking = cohorts.filter(
        (cohort) => cohort.decided && cohort.askDeviation !== null && cohort.bidDeviation !== null
    );
    const undecidable = {
        decidable: false,
        verdict: 'insufficient',
        from: null,
        to: null,
        askMove: null,
        bidMove: null,
    };

    if (speaking.length < 2) {
        return {
            ...undecidable,
            text:
                'Not enough cohorts carry both an ask- and a bid-priced median to say what moved' +
                (cohorts.length > 1 ? ' between them' : ''),
        };
    }

    const from = speaking[0];
    const to = speaking[speaking.length - 1];
    if (from.pricingMode !== to.pricingMode || from.pricingMode === 'mixed') {
        return {
            ...undecidable,
            verdict: 'mode_changed',
            from: from.version,
            to: to.version,
            text:
                `Can't tell what moved at ${from.version} → ${to.version}: the forecasts were priced on ` +
                'different Buy and Sell sides, and a change of sides moves both series',
        };
    }
    const askMove = to.askDeviation - from.askDeviation;
    const bidMove = to.bidDeviation - from.bidDeviation;
    // "at", never "because of": the boundary is a date, and the market, the
    // gear and the zone crossed it alongside the release
    const boundary = `at ${from.version} → ${to.version}`;
    const figures = `ask ${pct(askMove)}, bid ${pct(bidMove)} ${boundary}`;
    const base = { decidable: true, from: from.version, to: to.version, askMove, bidMove };

    // The two series are one move of the middle price and one change in the gap between them
    const midMove = (askMove + bidMove) / 2;
    const spreadMove = askMove - bidMove;
    const sizes = [askMove, bidMove, spreadMove].map(Math.abs);
    if (sizes.every((size) => size < gapPercent)) {
        return { ...base, verdict: 'steady', text: `Neither series moved ${boundary} (${figures})` };
    }
    // The larger of the two names the move; the other is said too only when it clears the bar on its own
    const marketLeads = Math.abs(midMove) >= Math.abs(spreadMove);
    const marketSaid = marketLeads || Math.abs(midMove) >= gapPercent;
    const spreadSaid = !marketLeads || Math.abs(spreadMove) >= gapPercent;
    // Both series are the same runs, so a lucky drop moves them together and reads as the market
    const allowances = [from.verdict?.allowance, to.verdict?.allowance];
    const beyondLuck =
        allowances.every((value) => Number.isFinite(value)) && Math.abs(midMove) > allowances[0] + allowances[1];

    if (marketSaid && !beyondLuck) {
        const spread = spreadSaid ? 'The spread moved; ' : '';
        const unjudged = from.verdict?.rated === 0 && to.verdict?.rated === 0;
        const market = unjudged ? 'no verdict on the market' : 'not enough runs to tell whether the market moved';
        return {
            ...base,
            decidable: spreadSaid,
            verdict: spreadSaid ? 'spread_moved' : 'insufficient',
            text: `${spread}${market} ${boundary} (${figures})`,
        };
    }
    if (marketSaid && spreadSaid) {
        return { ...base, verdict: 'both', text: `The market and the spread both moved ${boundary} (${figures})` };
    }
    if (marketSaid) {
        return { ...base, verdict: 'market_moved', text: `The market moved, not the spread, ${boundary} (${figures})` };
    }
    return { ...base, verdict: 'spread_moved', text: `The spread moved, not the goods, ${boundary} (${figures})` };
}

/**
 * How much of a group's measured profit was only ever available at the ask.
 *
 * Every pair records the same run priced twice: `actual` values the loot at the
 * ask, which is what it fetches if somebody eventually buys your listing, and
 * `actualBid` at the bid, which is what it fetches right now. The forecasts, and
 * the deviations on this panel, are priced on the player's own Buy and Sell
 * sides (`actualOnSides`; a pair recorded before that field read the run at the
 * ask). This compares the two raw figures, never the sided one: a skill whose
 * output is thinly traded can be quoted at a rate that is real only for a player
 * willing to sit in the order book for a week.
 *
 * The gap is expressed as a share of the ask-priced figure — "a fifth of this is
 * spread" is actionable in a way that "1.2M/h of spread" is not.
 *
 * Pairs recorded before `actualBid` existed carry none, and are counted rather
 * than read as a zero spread — no gap and no measurement are not the same claim.
 *
 * @param {Array<Object>} records - Pairs carrying `actual` and `actualBid`
 * @param {Object} [options] - Rules
 * @param {number} [options.minSamples] - Pairs needed before the share is called
 * @returns {{rated: number, withoutBid: number, askShare: number|null, verdict: string,
 *   text: string, detail: string}}
 */
export function bidSpread(records, options = {}) {
    const { minSamples = DEFAULT_MIN_SAMPLES } = options;

    const shares = [];
    let withoutBid = 0;
    for (const record of records || []) {
        if (!record || !Number.isFinite(record.actual)) continue;
        if (!Number.isFinite(record.actualBid)) {
            withoutBid += 1;
            continue;
        }
        // Same guard as `deviationPercent`: a run that netted nothing has no
        // scale for a share to be a share of
        if (Math.abs(record.actual) < 1) continue;
        shares.push(((record.actual - record.actualBid) / Math.abs(record.actual)) * 100);
    }

    const askShare = median(shares);
    const rated = shares.length;

    if (rated < minSamples || askShare === null) {
        return {
            rated,
            withoutBid,
            askShare,
            verdict: 'insufficient',
            text: 'Too few bid-priced runs to call',
            detail:
                `${rated} of the ${minSamples} runs this needs carry a bid-priced figure` +
                (withoutBid ? ` (${withoutBid} recorded without one)` : '') +
                '. Below that the spread is one run’s order book, not this skill’s.',
        };
    }

    const rounded = Math.round(Math.abs(askShare));
    const sentence =
        askShare >= 0
            ? `${rounded}% of the ask-priced profit depends on selling into the ask`
            : `${rounded}% more than the ask-priced profit if sold at the bid`;

    return {
        rated,
        withoutBid,
        askShare,
        verdict: askShare >= 0 ? 'ask_dependent' : 'bid_favoured',
        text: sentence,
        detail:
            `Median over ${rated} run${rated === 1 ? '' : 's'}${withoutBid ? ` (${withoutBid} without a bid figure)` : ''}. ` +
            'The same runs valued twice: at the ask, which is what a listing eventually fetches, ' +
            'and at the bid, which is what it fetches this second. The forecast and its deviation are ' +
            'priced on your Buy and Sell sides (runs recorded before that was stored read the actual at ' +
            'the ask); this share is the part of the ask figure you only collect by waiting for a buyer.',
    };
}

/**
 * The same comparison a day at a time, so a gap that opened recently can be told
 * from one that has always been there.
 *
 * @param {Array<Object>} records - `{predicted, actual, t}` pairs
 * @param {Object} [options] - Window
 * @param {number} [options.now] - Clock
 * @param {number} [options.days] - How many days back to cover
 * @returns {Array<{day: string, samples: number, predictedMean: number, actualMean: number, deviation: number|null}>}
 *   Oldest first, bucketed by the reader's own calendar day
 */
/**
 * The calendar day a timestamp falls on, in the reader's own timezone.
 *
 * `toISOString().slice(0, 10)` buckets by UTC day, which for anyone west of
 * Greenwich splits an evening's actions across two rows and mislabels both.
 * A day here means the day the user experienced.
 * @param {number} timestamp - Epoch ms
 * @returns {string} `YYYY-MM-DD`
 */
function localDayKey(timestamp) {
    const d = new Date(timestamp);
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${month}-${day}`;
}

export function dailySeries(records, { now = serverNow(), days = 7, noiseOf = null } = {}) {
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const buckets = new Map();

    for (const record of records || []) {
        if (!record || !Number.isFinite(record.predicted) || !Number.isFinite(actualOf(record))) continue;
        if (!record.t || record.t < cutoff) continue;
        // Stamped on the server's clock: placed in the day this device's own clock was in
        const day = localDayKey(localTimeOf(record.t));
        if (!buckets.has(day)) buckets.set(day, []);
        buckets.get(day).push(record);
    }

    return [...buckets.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([day, group]) => {
            const predictedMean = mean(group.map((r) => r.predicted));
            const actualMean = mean(group.map((r) => actualOf(r)));
            return {
                day,
                samples: group.length,
                verdict: calibrationVerdict(group, { noiseOf }),
                predictedMean,
                actualMean,
                deviation: median(group.map((r) => deviationPercent(r.predicted, actualOf(r)))),
            };
        });
}
