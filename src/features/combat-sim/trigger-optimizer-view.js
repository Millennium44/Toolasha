/**
 * Trigger Optimizer: the options that live in the "Triggers" chip, and the
 * results box. Pure string builders, so the panel stays a thin wire-up and the
 * markup can be tested without one.
 */

import { formatKMB } from '../../utils/formatters.js';
import {
    PRECISIONS,
    DEFAULT_PRECISION,
    DUNGEON_FAIL_POINTS_PER_PER_HOUR,
    MIN_GAIN,
    MIN_GAIN_OPTIONS,
    DEFAULT_TUNABLE_SCOPE,
    OBJECTIVES,
    DEFAULT_OBJECTIVE,
    describeRow,
    verdictBound,
} from './trigger-tuning.js';
import { describeTriggerRows, buildConditionEditorChanges } from './lab-condition-search.js';
import { chatCopyBarHtml, triggerHasChatContent } from './chat-summary.js';
import { collapseHeaderHtml } from './collapsible-sections.js';
import { GAME_COLORS } from '../../utils/game-look.js';

const ACCENT = '#4a9eff';
const BTN_STYLE =
    'background:rgba(74, 158, 255, 0.2); border:1px solid rgba(74, 158, 255, 0.4); color:#4a9eff; ' +
    'padding:3px 10px; border-radius:4px; font-size:11px; font-weight:600; cursor:pointer; font-family:inherit;';
const SELECT_STYLE =
    'background:' +
    GAME_COLORS.inputBackground +
    '; color:#e0e0e0; border:1px solid ' +
    GAME_COLORS.inputBorder +
    '; border-radius:3px; padding:2px 4px; font-size:11px;';

/**
 * Escape text for HTML.
 * @param {*} text
 * @returns {string}
 */
export function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * The Tune triggers section's controls: party scope, which triggers, objective, precision, min gain, condition search.
 * @returns {string} HTML
 */
export function triggerSectionOptionsHtml() {
    const precisionOptions = Object.values(PRECISIONS)
        .map(
            (p) => `<option value="${p.key}"${p.key === DEFAULT_PRECISION ? ' selected' : ''}>${esc(p.label)}</option>`
        )
        .join('');
    const objectiveOptions = OBJECTIVES.map(
        (o) => `<option value="${o.key}"${o.key === DEFAULT_OBJECTIVE ? ' selected' : ''}>${esc(o.label)}</option>`
    ).join('');
    const minGainOptions = MIN_GAIN_OPTIONS.map(
        (v) => `<option value="${v}"${v === MIN_GAIN ? ' selected' : ''}>Min gain ${v}</option>`
    ).join('');
    return `
            <select class="toolasha-select" id="mwi-csim-trigger-scope" style="${SELECT_STYLE}"
                title="Selected player tunes only the triggers of the player picked in the Player box and judges them on that player's results. Whole party tunes every member's triggers and judges the party total.">
                <option value="me" selected>Selected player</option>
                <option value="party">Whole party</option>
            </select>
            <select class="toolasha-select" id="mwi-csim-trigger-include" style="${SELECT_STYLE}"
                title="Which triggers to tune: ability enemy-HP gates, food and drink HP/MP thresholds, or both.">
                <option value="both"${DEFAULT_TUNABLE_SCOPE === 'both' ? ' selected' : ''}>Abilities + food</option>
                <option value="abilities">Abilities only</option>
                <option value="consumables">Food &amp; drinks only</option>
            </select>
            <span style="display:inline-flex; align-items:center; gap:4px; flex-wrap:nowrap;">
                <span style="color:#888; font-size:11px;">Optimize for</span>
                <select class="toolasha-select" id="mwi-csim-trigger-objective" style="${SELECT_STYLE}"
                    title="Optimize for: Balanced weighs EXP/h, profit/h, DPS and encounters/h equally. XP/h or Profit/h judges a change on that one rate alone. Every choice loses 10 points per extra death per hour, and in a dungeon 40 per extra failed run per hour.">
                    ${objectiveOptions}
                </select>
            </span>
            <select class="toolasha-select" id="mwi-csim-trigger-precision" style="${SELECT_STYLE}"
                title="How long each candidate value is simulated. Quick is a rough pass; Precise tightens the error bars and takes several times longer.">
                ${precisionOptions}
            </select>
            <select class="toolasha-select" id="mwi-csim-trigger-mingain" style="${SELECT_STYLE}"
                title="Min gain: the smallest score gain worth offering, in score points. A change must also pass a 95% check against luck on fresh seeds, whatever this is set to.">
                ${minGainOptions}
            </select>
            <label style="display:inline-flex; align-items:center; gap:4px; color:#888; font-size:11px; cursor:pointer;"
                title="Also try different trigger conditions, not just different numbers: the buffs this zone's monsters cast on themselves or on you, your own buffs, and HP/MP readings, alone and ANDed in pairs. Runs after the threshold tuning for the selected player's abilities and food/drinks (per the choice above), takes many more sims, and its results are for you to enter by hand.">
                <input type="checkbox" id="mwi-csim-trigger-conditions" style="margin:0; cursor:pointer;">Search new conditions (slow)
            </label>`;
}

/**
 * The cost line shown before a run, in the same words the Lab's section uses.
 * @param {Object|null} estimate - From `estimateTriggerRun`
 * @returns {string} Plain text ('' when there is no estimate)
 */
export function describeTriggerEstimate(estimate) {
    if (!estimate) return '';
    const rows = estimate.tunables?.length || 0;
    const conditionSims = Number(estimate.condition?.sims) || 0;
    const slots = estimate.condition?.slots || 0;
    const conditions =
        slots > 0
            ? `Condition search: up to ${conditionSims.toLocaleString('en-US')} more fight sims ` +
              `(${slots} slot${slots === 1 ? '' : 's'}).`
            : estimate.searchConditions
              ? 'Condition search: no slot to search.'
              : '';
    if (rows === 0) {
        if (slots > 0) return conditions;
        const none = `No tunable trigger rows for ${estimate.wholeParty ? 'this party' : 'this player'}.`;
        return conditions ? `${none} ${conditions}` : none;
    }
    return (
        `About ${estimate.thresholdSims.toLocaleString('en-US')} fight sims ` +
        `(${rows} trigger row${rows === 1 ? '' : 's'}).` +
        (conditions ? ` ${conditions}` : '')
    );
}

const sign = (v, text) => (v < 0 ? text : `+${text}`);
const fmtScore = (v) => sign(v, v.toFixed(1));
const fmtRate = (v) => sign(v, formatKMB(Math.round(v)));
const fmtDeaths = (v) => sign(v, v.toFixed(3));
/**
 * The ± a figure prints: the 95% range (t value for its own seed count times the standard error, the same
 * `verdictBound` the verify rows use). A record from an older build carries no seed count and prints its bare
 * standard error, labeled as one.
 * @param {number} v - Standard error
 * @param {number} [seeds] - Seeds the figure was measured on
 * @returns {string} e.g. `2.4 (95%)`
 */
const fmtSe = (v, seeds) => {
    if (!(seeds >= 2)) return Number.isFinite(v) ? `${v.toFixed(1)} (1 SE)` : '?';
    const bound = verdictBound(v, seeds);
    return Number.isFinite(bound) ? `${bound.toFixed(1)} (95%)` : '?';
};

/**
 * The best candidate the search measured when no change was accepted, said plainly as not a
 * recommendation: the candidate with its gain in the objective's own score points (the unit the
 * accepted changes use), or that the current setting measured best. Display only.
 * @param {Object|null|undefined} best - `result.bestMeasured`: a tunable plus `from`, `to`, `deltaScore`, `se`
 * @param {Object} gameData - Game data payload (display names)
 * @returns {string} HTML ('' when nothing was measured)
 */
export function triggerBestHtml(best, gameData) {
    if (!best || !Number.isFinite(best.deltaScore)) return '';
    const text =
        best.deltaScore > 0
            ? `Best found: ${esc(best.itemName)} — ${esc(describeRow(best, gameData, best.to))} ` +
              `(was ${esc(best.from)}), Δscore ${esc(fmtScore(best.deltaScore))} ± ${esc(fmtSe(best.se, best.seeds))} ` +
              '(within noise, not a recommendation).'
            : 'Current setting measured best.';
    return `<div style="color:#888; font-size:11px; margin:2px 0 0 8px;" data-csim-trigger-best="${esc(best.key)}">${text}</div>`;
}

/** Where a changed slot lives, as the game words it */
function slotWord(change) {
    if (change.slotType === 'abilities') return 'ability';
    return change.slotType === 'food' ? 'food' : 'drink';
}

/**
 * The condition search's part of the results box, in the run's objective score points.
 * @param {Object|undefined} conditions - `result.conditions`
 * @param {Object} gameData - Game data payload (the trigger names)
 * @returns {string} HTML ('' when the search was not run)
 */
export function conditionResultsHtml(conditions, gameData) {
    if (!conditions) return '';
    let body =
        `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-top:8px;">New conditions</div>` +
        '<div style="color:#888; font-size:11px;">The selected player only. Apply puts them in the sim editor to ' +
        'try; set any you want in the game by hand.' +
        (conditions.afterThresholds ? ' Searched after the threshold changes above; gains are on top of them.' : '') +
        '</div>';
    const skipped = {
        'no-slots': 'No ability, food or drink in this setup has a trigger the condition search can vary.',
        cap: "The condition search's sim limit is too small to measure a starting point, so it did not run.",
        profit: "Profit/h can't be valued for this setup, so there is nothing to optimize in the condition search.",
    }[conditions.skipped];
    if (skipped) return body + `<div style="color:#aaa; font-size:12px;">${esc(skipped)}</div>`;

    const bests = (conditions.bestMeasured || [])
        .filter((b) => Number.isFinite(b.deltaScore))
        .map((b) => {
            const text =
                b.deltaScore > 0
                    ? `Best found: ${esc(b.itemName)} (${slotWord(b)}), ${esc(describeTriggerRows(b.toRows, gameData))}, ` +
                      `Δscore ${esc(fmtScore(b.deltaScore))} ± ${esc(fmtSe(b.se, b.seeds))} (within noise, not a recommendation).`
                    : `${esc(b.itemName)} (${slotWord(b)}): Current setting measured best.`;
            return `<div style="color:#888; font-size:11px; margin:2px 0 0 8px;" data-csim-condition-best="${esc(b.key)}">${text}</div>`;
        })
        .join('');
    const changes = conditions.changes || [];
    if (conditions.reliable === false) {
        body +=
            '<div style="color:#ff9800; font-size:12px;">Some conditions looked better one at a time, but together ' +
            'they did not beat the current triggers on fresh seeds by a clear margin, so none are recommended.</div>' +
            bests;
    } else if (changes.length === 0) {
        body += `<div style="color:#aaa; font-size:12px;">No condition beat the current triggers by a clear margin${
            conditions.stopped ? ' before the run was stopped' : ''
        }.</div>${bests}`;
    }
    for (const c of changes) {
        body +=
            `<div style="font-size:12px; margin:4px 0 4px 8px;" data-csim-condition-change="${esc(c.key)}">` +
            `<span style="color:#e0e0e0;">${esc(c.itemName)}</span> <span style="color:#888;">(${slotWord(c)})</span><br>` +
            `<span style="color:${ACCENT}; font-weight:700;">${esc(describeTriggerRows(c.toRows, gameData))}</span><br>` +
            `<span style="color:#888;">was: ${esc(describeTriggerRows(c.fromRows, gameData))}</span><br>` +
            `<span style="color:#4caf50;">Δscore ${esc(fmtScore(c.deltaScore))} ± ${esc(fmtSe(c.se, c.seeds))}</span></div>`;
    }
    if (conditions.combined) {
        const c = conditions.combined;
        const good = conditions.reliable !== false && c.deltaScore > 0;
        body +=
            `<div style="font-size:12px; margin-top:6px;"><b>All new conditions together</b> (fresh seeds, ${esc(c.seeds)} runs): ` +
            `<span style="color:${good ? '#4caf50' : '#ff9800'};">Δscore ${esc(fmtScore(c.deltaScore))} ± ${esc(fmtSe(c.se, c.seeds))}</span></div>`;
    } else if (changes.length > 0) {
        // Stopped after slots passed one at a time but before the all-together check: not yet recommendations
        body +=
            '<div style="font-size:11px; color:#ff9800; margin-top:6px;" data-csim-condition-unconfirmed>Stopped before ' +
            'the all-together check ran; these passed one at a time and may not hold together.</div>';
    }
    if (conditions.capped) {
        body +=
            '<div style="font-size:11px; color:#ff9800; margin-top:4px;">Stopped at the limit on condition-search sims; ' +
            'abilities and consumables after that point were not searched.</div>';
    }
    return body;
}

function deltaCells(c, profitKnown = true, estimatedMark = '') {
    // A profit figure with an unpriced item or a failed valuation in it is not shown as if it were one
    const profit = profitKnown ? fmtRate(c.deltaProfit) : '? (not valued)';
    const xp = esc(fmtRate(c.deltaXp));
    // A profit that counted a price only the game's value map supplied is a guess: marked, never plain
    const mark = profitKnown ? estimatedMark : '';
    return `ΔEXP/h ${xp} · Δprofit/h ${mark}${esc(profit)} · Δdeaths/h ${esc(fmtDeaths(c.deltaDeaths))}`;
}

/**
 * The names of items priced only from the game's value map, for a tooltip.
 * @param {Array<string>} hrids - Item hrids
 * @param {Object} [gameData] - Game data payload (display names)
 * @returns {string}
 */
function estimatedNames(hrids, gameData) {
    return [...new Set((hrids || []).map((hrid) => gameData?.itemDetailMap?.[hrid]?.name || humanizeHrid(hrid)))].join(
        ', '
    );
}

/**
 * The "~" in front of a profit change that counted a consumable or key priced only from the game's value map.
 * @param {Object} result - From `runTriggerOptimization`
 * @param {Object} [gameData] - Game data payload (display names)
 * @returns {string} HTML, '' when profit counted only quoted prices
 */
function estimatedProfitMark(result, gameData) {
    if (!result?.estimated?.length) return '';
    const title =
        `Estimated: ${estimatedNames(result.estimated, gameData)} priced from the game's market value ` +
        '(no order book), not a market quote.';
    return `<span data-profit-estimated style="color:#e8a87c;" title="${esc(title)}">~</span>`;
}

/**
 * Why profit could not be valued: the unpriced items by name, and/or a valuation that failed.
 * @param {Object} result - From `runTriggerOptimization`
 * @param {Object} gameData - Game data payload (display names)
 * @returns {string} Plain text, without a trailing period
 */
export function profitUnvaluedReason(result, gameData) {
    const names = [
        ...new Set((result?.unpriced || []).map((hrid) => gameData?.itemDetailMap?.[hrid]?.name || humanizeHrid(hrid))),
    ];
    const parts = [];
    if (names.length > 0) parts.push(`${names.join(', ')} ${names.length === 1 ? 'has' : 'have'} no price`);
    if (result?.valuationFailed) parts.push('the valuation failed');
    return parts.length > 0 ? `profit can't be valued: ${parts.join('; ')}` : "profit can't be valued";
}

function humanizeHrid(hrid) {
    const tail = String(hrid).split('/').pop() || String(hrid);
    return tail.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * What the score means, for the footer.
 * @param {string} [objective] - An OBJECTIVES key
 * @param {Object} [options]
 * @param {boolean} [options.dungeon] - The zone is a dungeon, so failed runs are scored too
 * @returns {string} Plain text
 */
export function objectiveFooterText(objective, { dungeon = false } = {}) {
    const deaths = dungeon
        ? `less 10 points per extra death per hour and ${DUNGEON_FAIL_POINTS_PER_PER_HOUR} per extra failed dungeon run per hour`
        : 'less 10 points per extra death per hour';
    if (objective === 'xp') return `Optimizing for XP/h: score is the percent change in EXP/h, ${deaths}.`;
    const profitScale =
        "profit/h is taken as a percent of the fight's loot value or consumable spend, whichever is larger";
    if (objective === 'profit') {
        return `Optimizing for profit/h: score is the percent change in profit/h, ${deaths}; ${profitScale}.`;
    }
    return `Score is the average of the EXP/h, profit/h, DPS and encounters/h changes, ${deaths}; ${profitScale}.`;
}

/**
 * One-line outcome of a trigger run, shown beside the title while the result is minimized.
 * @param {Object|null} result - Optimizer result (null when stopped before the baseline)
 * @returns {string} Plain text
 */
export function triggerHeadline(result) {
    const text = headlineText(result);
    return result?.fineTuneOnly ? `Fine-tune of the applied conditions only: ${text}` : text;
}

/**
 * How many condition changes a result recommends: the ones Apply would make. A search stopped before its
 * all-together check has `changes` the box calls "not yet recommendations", and Apply refuses them.
 * @param {Object} result - Optimizer result
 * @returns {number}
 */
function confirmedConditionChanges(result) {
    return buildConditionEditorChanges(result.conditions, 'x').length;
}

/**
 * The headline of a search stopped with condition changes that passed one at a time only.
 * @param {Object} result - Optimizer result
 * @returns {string|null} Text, or null when there are none waiting on the all-together check
 */
function unconfirmedConditionsText(result) {
    const count = result.conditions?.changes?.length || 0;
    if (count === 0 || result.conditions.combined) return null;
    return `Stopped early: ${count} condition change${count === 1 ? '' : 's'} not checked together yet`;
}

function headlineText(result) {
    if (!result) return 'Stopped before the baseline finished';
    if (result.noTunables) {
        // No thresholds to tune, but the condition search may still have an answer, and the expanded view shows it
        const conditionChanges = confirmedConditionChanges(result);
        if (conditionChanges > 0) {
            return `${conditionChanges} condition change${conditionChanges === 1 ? '' : 's'} recommended`;
        }
        return unconfirmedConditionsText(result) || 'Nothing to tune';
    }
    if (result.profitLeftOut && result.objective === 'profit') return 'Nothing recommended: profit cannot be counted';
    if (result.reliable === false) return 'No reliable improvement found';
    const changes = result.changes?.length || 0;
    const found = changes + confirmedConditionChanges(result);
    if (found > 0) return `${found} change${found === 1 ? '' : 's'} recommended`;
    const unconfirmed = unconfirmedConditionsText(result);
    if (unconfirmed) return unconfirmed;
    if (!changes && (result.unused || []).length > 0 && !(result.unchanged || []).length) {
        return 'No trigger came into play in this fight';
    }
    return 'No change beat the current thresholds';
}

/**
 * A verify figure in the unit the engine measured it in, signed.
 * @param {number} value - A mean or standard error
 * @param {string} unit - `gold/hr`, `%`, `points`, `attempts` or `deaths/hr`
 * @param {Object} [options]
 * @param {boolean} [options.signed] - Prefix a plus or minus (default); false for a standard error
 * @returns {string}
 */
export function formatVerifyFigure(value, unit, { signed = true } = {}) {
    if (!Number.isFinite(value)) return '—';
    const sign = !signed ? '' : value > 0 ? '+' : value < 0 ? '−' : '';
    const abs = Math.abs(value);
    if (unit === 'gold/hr') return `${sign}${formatKMB(Math.round(abs))}`;
    if (unit === '%') return `${sign}${abs.toFixed(2)}%`;
    if (unit === 'attempts') return `${sign}${abs.toFixed(2)} attempts`;
    if (unit === 'deaths/hr') return `${sign}${abs.toFixed(3)} deaths/hr`;
    return `${sign}${abs.toFixed(2)} pts`;
}

/**
 * The ± a verify prints: the bound the verdict was judged on (the 95% t value for the seeds that produced it times
 * the standard error), labeled so it reads as the same 95% range the row bars show.
 * @param {{se: number, seeds: number, unit: string}} entry - A verify entry or row
 * @returns {string} e.g. `±2.36 pts (95%)`, or `±— (95%)` when there is no bound
 */
export function verifyRangeText({ se, seeds, unit }) {
    return `±${formatVerifyFigure(verdictBound(se, seeds), unit, { signed: false })} (95%)`;
}

/**
 * The chip a verified row carries: confirmed, not confirmed, worse or error, with the measured figure.
 * @param {Object} entry - `{ verdict, mean, se, unit, stopped, error }`
 * @returns {string} HTML
 */
/**
 * What a verify measured, for a hover: the figure (with its 95% range, or the deaths change in words), the seeds
 * and, for deaths, the pooled counts. Empty for no entry.
 * @param {Object|null} entry - A verify verdict entry
 * @returns {string} Plain text
 */
export function verifyTipText(entry) {
    if (!entry) return '';
    return verifyFigureParts(entry).tip;
}

/**
 * The figure and hover text of a verify entry, shared by the chip and `verifyTipText`.
 * @param {Object} entry - A verify verdict entry
 * @returns {{figure: string, tip: string}}
 */
function verifyFigureParts(entry) {
    // Deaths are measured as a change (candidate minus baseline) where fewer is better: said in words, so a
    // reduction does not read as a loss behind its minus sign
    const deathsWord = entry?.unit === 'deaths/hr' && Number.isFinite(entry?.mean) && entry.mean !== 0;
    // A profit gain that counted a price only the value map supplied is a guess
    const guess = entry?.unit === 'gold/hr' && entry?.estimated?.length ? '~' : '';
    const figure = Number.isFinite(entry?.mean)
        ? deathsWord
            ? `${formatVerifyFigure(entry.mean, entry.unit, { signed: false })}${entry.mean < 0 ? ' fewer' : ' more'}`
            : entry?.unit === 'deaths/hr'
              ? formatVerifyFigure(entry.mean, entry.unit)
              : `${guess}${formatVerifyFigure(entry.mean, entry.unit)} ${verifyRangeText(entry)}`
        : '';
    const counts = entry?.deaths ? ` Deaths: ${entry.deaths.baseline} before, ${entry.deaths.candidate} after.` : '';
    const estimatedTip = guess
        ? ` ~: ${estimatedNames(entry.estimated)} priced from the game's market value, not a market quote.`
        : '';
    const tip = `Re-measured on fresh seeds${figure ? `: ${figure}` : ''}${entry?.seeds ? ` over ${entry.seeds} seeds` : ''}${counts ? `.${counts}` : ''}${estimatedTip}`;
    return { figure, tip };
}

/**
 * A verify verdict as a small chip.
 * @param {Object} entry - A verify verdict entry
 * @returns {string} HTML
 */
export function verifyChipHtml(entry) {
    const stopped = entry?.stopped ? ' (stopped)' : '';
    const base = 'display:inline-block; margin-left:6px; padding:0 5px; border-radius:3px; font-size:10px; ';
    const { figure, tip } = verifyFigureParts(entry);
    let style;
    let text;
    if (entry?.verdict === 'confirmed') {
        style = 'background:rgba(76,175,80,0.2); color:#8bc34a;';
        text = `✓ confirmed ${figure}`;
    } else if (entry?.verdict === 'worse') {
        style = 'background:rgba(244,67,54,0.2); color:#f44336;';
        text = `✗ worse ${figure}`;
    } else if (entry?.verdict === 'error') {
        style = 'background:rgba(255,152,0,0.2); color:#ff9800;';
        text = 'error';
    } else {
        style = 'background:rgba(150,150,150,0.2); color:#999;';
        text = entry?.tooFew ? 'too few deaths to tell' : 'not confirmed';
    }
    // Profit counted an unpriced item at zero: the verdict (or the balanced score's profit term) cannot stand on it
    let title = entry?.verdict === 'error' ? `Verify failed${entry.error ? `: ${entry.error}` : ''}` : tip;
    if (entry?.tooFew) {
        title = `Too few deaths in either run to tell the two apart (${entry.deaths?.baseline ?? 0} before, ${entry.deaths?.candidate ?? 0} after): this is not a confirmation.`;
    }
    if (entry?.profitLeftOut && entry.verdict !== 'error') {
        const items = entry.unpriced?.length ? ` (${entry.unpriced.join(', ')})` : '';
        text = entry.verdict === 'not-confirmed' && !figure ? 'profit could not be valued' : `${text}, profit left out`;
        style += ' border:1px solid #ff9800;';
        title = `Some items had no price, so profit was left out of this judgement${items}`;
    }
    return `<span data-verify-chip="${esc(entry?.verdict || 'not-confirmed')}" style="${base}${style}" title="${esc(title)}">${esc((text + stopped).trim())}</span>`;
}

/** What each refusal from the verify engine says */
const REFUSED_TEXT = {
    unavailable: 're-run the analysis to verify',
    nothing: 'nothing to verify: no change was recommended',
    seeds: 'too few seeds to judge',
    context: 're-run the analysis to verify',
    rows: 'no rows to verify',
    metric: 'this metric cannot be verified',
};

/**
 * The Verify block under a trigger result: a button (when the result can be verified), a muted
 * "re-run to verify" line (when it is a remembered result that cannot), and the last verdict.
 * @param {Object|null} result - A tuner result; the last verdict is `result.verifyOutcome`
 * @param {Object} [options]
 * @param {boolean} [options.canVerify] - `canVerifyTriggerResult(result)`
 * @param {boolean} [options.cached] - The result is a remembered one
 * @param {boolean} [options.running] - A verify is in flight
 * @returns {string} HTML
 */
export function triggerVerifyHtml(result, { canVerify = false, cached = false, running = false } = {}) {
    const empty = '<div id="mwi-csim-trigger-verify"></div>';
    if (!result) return empty;
    // No thresholds to tune: only the condition search can have something to re-measure
    if (result.noTunables && !(result.conditions?.changes?.length || result.conditions?.bestMeasured?.length)) {
        return empty;
    }
    const muted = (text) => `<span style="color:#888; font-size:11px;">${esc(text)}</span>`;
    let inner = '';
    if (canVerify) {
        inner +=
            `<button id="mwi-csim-trigger-verify-btn" style="${BTN_STYLE}"${running ? ' disabled' : ''} ` +
            `title="Re-measures the recommended setting (or the best one found) against your current triggers on ` +
            `fresh seeds, longer than the search ran">${running ? 'Verifying…' : 'Verify'}</button>`;
    } else if (cached) {
        inner += muted('Remembered result: re-run to verify.');
    } else {
        return empty;
    }
    const out = result.verifyOutcome;
    if (out && !running) {
        if (out.refused) {
            inner += ` ${muted(`Not verified: ${REFUSED_TEXT[out.refused] || out.refused}.`)}`;
        } else if (out.rows?.[0]) {
            const row = out.rows[0];
            const basis = out.basis === 'recommended' ? 'recommended changes' : out.basis ? 'best found' : '';
            inner += verifyChipHtml({ ...row, unit: out.unit, stopped: Boolean(out.stopped) && row.seeds < out.seeds });
            if (row.verdict !== 'error') {
                inner += ` ${muted(
                    `${out.unit === 'gold/hr' && row.estimated?.length ? '~' : ''}${formatVerifyFigure(row.mean, out.unit)} ${verifyRangeText({ se: row.se, seeds: row.seeds, unit: out.unit })} ` +
                        `over ${row.seeds} fresh seeds${basis ? ` · ${basis}` : ''}`
                )}`;
                if (row.meetsMinGain === false) inner += ` ${muted('below your minimum gain')}`;
                if (row.profitLeftOut) inner += ` ${muted('profit could not be valued')}`;
            }
        } else if (out.stopped) {
            inner += ` ${muted('Verify stopped before any seed finished.')}`;
        } else if (out.error) {
            inner += ` ${muted(`Verify failed: ${out.error}`)}`;
        }
    }
    return `<div id="mwi-csim-trigger-verify" style="margin-top:8px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">${inner}</div>`;
}

/**
 * The Apply and Copy buttons. Apply covers both kinds of change: threshold values and, when the condition
 * search's all-together check ran, new conditions. Copy as text is the threshold lines only.
 * @param {Object} result - A tuner result
 * @param {boolean} canApply - A sim editor is open to write into
 * @returns {string} HTML ('' when there is nothing to apply or copy)
 */
function applyBarHtml(result, canApply) {
    const thresholds = (result.changes || []).length > 0;
    // The condition rows belong to the player the search ran for; the editor resolves which at click time
    const conditions = buildConditionEditorChanges(result.conditions, 'x').length > 0;
    if (!thresholds && !conditions) return '';
    const label = thresholds ? 'Apply to sim editor' : 'Apply new conditions';
    const what =
        thresholds && conditions ? 'threshold values and new conditions' : thresholds ? 'values' : 'conditions';
    return (
        `<div style="display:flex; gap:8px; margin-top:8px;">` +
        `<button id="mwi-csim-trigger-apply" style="${BTN_STYLE}"${canApply ? '' : ' disabled'} ` +
        `title="Writes the new ${what} into this simulator's trigger editor so the next Simulate uses them. Nothing is sent to the game.">${label}</button>` +
        (thresholds
            ? `<button id="mwi-csim-trigger-copy" style="${BTN_STYLE}" title="Copies one line per change, to enter in the game yourself">Copy as text</button>`
            : '') +
        `</div>`
    );
}

/**
 * The Fine-tune block under the Apply buttons: empty until new conditions were applied, then a button to tune
 * their numbers (the condition search tries fixed 25/50/75% points) or a line saying there is nothing to tune.
 * @param {{count: number, running?: boolean}|null} state - `count` is the tunable rows in the applied slots
 * @returns {string} HTML
 */
export function triggerFineTuneHtml(state) {
    const empty = '<div id="mwi-csim-trigger-finetune"></div>';
    if (!state) return empty;
    const muted = (text) => `<span style="color:#888; font-size:11px;">${esc(text)}</span>`;
    const inner =
        state.count > 0
            ? `<button id="mwi-csim-trigger-finetune-btn" style="${BTN_STYLE}"${state.running ? ' disabled' : ''} ` +
              `title="Runs the threshold tuner on the applied conditions' slots only, on top of what you applied">Fine-tune</button> ` +
              muted(
                  `Applied. Tunes ${state.count} value${state.count === 1 ? '' : 's'} in the changed slot${state.count === 1 ? '' : 's'}.`
              )
            : muted('Applied. Nothing to fine-tune: these conditions have no number the tuner searches.');
    return `<div id="mwi-csim-trigger-finetune" style="margin-top:6px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">${inner}</div>`;
}

/**
 * The results box: changes grouped by player, sorted by impact, with the
 * all-together line at the bottom and the Apply / Copy buttons.
 * @param {Object|null} result - From `runTriggerOptimization`
 * @param {Object} gameData - Game data payload (display names)
 * @param {Object} [options] - `{ canApply, cached, verify }`; `cached` labels a remembered result and offers Run again;
 *   `verify` is `{ canVerify }` and adds the Verify block (see `triggerVerifyHtml`)
 * @returns {string} HTML
 */
export function renderTriggerResultsHtml(
    result,
    gameData,
    { canApply = true, cached = false, verify = null, chat = null } = {}
) {
    // Copy for chat: `chat` is `{ canIncludeUpgrades, includeUpgrades }`; the bar is drawn only when there is a message
    const chatBar = () =>
        triggerHasChatContent(result)
            ? chatCopyBarHtml({
                  buttonId: 'mwi-csim-trigger-chat-copy',
                  toggleId: chat ? 'mwi-csim-trigger-chat-upgrades' : null,
                  toggleDisabled: !chat?.canIncludeUpgrades,
                  includeUpgrades: Boolean(chat?.includeUpgrades),
                  style: BTN_STYLE,
              })
            : '';
    const cachedLabel = cached
        ? ` <span style="color:#888; font-weight:400; font-size:11px;">Last result (unchanged setup)</span>` +
          ` <button id="mwi-csim-trigger-rerun" style="${BTN_STYLE} margin-left:6px;" ` +
          `title="Runs the trigger search again on fresh seeds">Run again</button>`
        : '';
    const head = collapseHeaderHtml({
        key: 'trigger',
        title: `Trigger tuning${result?.fineTuneOnly ? ' (fine-tune of the applied conditions only)' : ''}${cachedLabel}`,
        summary: triggerHeadline(result),
        style: `color:${ACCENT}; font-weight:700; font-size:13px; margin-bottom:4px;`,
    });
    const fineTuneSlot = (r) =>
        buildConditionEditorChanges(r.conditions, 'x').length > 0 ? triggerFineTuneHtml(null) : '';
    const wrap = (inner) =>
        `<div id="mwi-csim-trigger-results" style="border:1px solid ${GAME_COLORS.border}; border-radius:6px; padding:8px 10px; margin:8px 0;">${head}${inner}</div>`;

    if (!result) return wrap('<div style="color:#888; font-size:12px;">Stopped before the baseline finished.</div>');
    if (result.noTunables) {
        const who = result.scope === 'party' ? "party's" : "player's";
        const message =
            result.include === 'abilities'
                ? 'No tunable ability triggers in this setup: none of the ' +
                  `${who} abilities have a trigger that compares an enemy's HP to a number.`
                : result.include === 'consumables'
                  ? 'No tunable food or drink triggers in this setup: none of the ' +
                    `${who} food or drinks have a trigger that compares an HP or MP reading to a number.`
                  : `Nothing to tune: none of the ${who} ability or food triggers compare an HP or MP ` +
                    'reading to a number.';
        // With the condition search on, "no thresholds" is not the end: the conditions block still has its answer
        // A condition scored without profit still says so, as the threshold path's footer does
        const leftOut =
            result.profitLeftOut && result.objective !== 'profit'
                ? `<div style="font-size:11px; color:#ff9800; margin-top:6px;">Profit/h left out of the score where it ` +
                  `could not be counted: ${esc(profitUnvaluedReason(result, gameData))}.</div>`
                : '';
        return wrap(
            `<div style="color:#888; font-size:12px;">${esc(message)}</div>` +
                conditionResultsHtml(result.conditions, gameData) +
                leftOut +
                applyBarHtml(result, canApply) +
                fineTuneSlot(result) +
                chatBar() +
                (verify ? triggerVerifyHtml(result, { canVerify: Boolean(verify.canVerify), cached }) : '')
        );
    }

    const changes = result.changes || [];
    const players = new Map();
    for (const c of changes) {
        if (!players.has(c.playerHrid)) players.set(c.playerHrid, { name: c.playerName, rows: [] });
        players.get(c.playerHrid).rows.push(c);
    }
    const showNames = players.size > 1 || result.scope === 'party';
    const unused = result.unused || [];
    const allUnused = unused.length > 0 && (result.unchanged || []).length === 0 && changes.length === 0;

    const profitKnown = !result.profitLeftOut;
    const guessMark = estimatedProfitMark(result, gameData);
    const profitReason = profitKnown ? '' : profitUnvaluedReason(result, gameData);
    let body = '';
    if (!profitKnown && result.objective === 'profit') {
        body +=
            `<div style="color:#ff9800; font-size:12px; font-weight:600;">Nothing recommended: ${esc(profitReason)}.</div>` +
            '<div style="color:#aaa; font-size:12px; margin-top:2px;">Profit/h counts an unpriced item at zero (a chest at its priced contents only), ' +
            'so any change would be a guess. Set a custom price for it, or optimize for Balanced or XP/h.</div>';
    } else if (result.reliable === false) {
        body +=
            '<div style="color:#ff9800; font-size:12px; font-weight:600;">No reliable improvement found.</div>' +
            '<div style="color:#aaa; font-size:12px; margin-top:2px;">Some values looked better in single runs, ' +
            'but the combination did not beat your current triggers on fresh seeds by a clear margin, so none ' +
            'are recommended.</div>' +
            triggerBestHtml(result.bestMeasured, gameData);
    } else if (changes.length === 0 && allUnused) {
        body +=
            '<div style="color:#e0e0e0; font-size:12px;">None of these triggers came into play in this fight, ' +
            'so no threshold could change the result.</div>';
    } else if (changes.length === 0) {
        body += '<div style="color:#e0e0e0; font-size:12px;">No change beat the current thresholds by a clear margin.';
        body += ' Your triggers are already about as good as this search can tell.</div>';
        body += triggerBestHtml(result.bestMeasured, gameData);
    }
    for (const { name, rows } of players.values()) {
        if (showNames)
            body += `<div style="color:#aaa; font-size:12px; font-weight:600; margin-top:6px;">${esc(name)}</div>`;
        for (const c of rows) {
            const row = describeRow(c, gameData, c.to);
            body +=
                `<div style="font-size:12px; margin:3px 0 3px 8px;">` +
                `<span style="color:#e0e0e0;">${esc(c.itemName)}</span> — ${esc(row)} ` +
                `<span style="color:#888;">(was ${esc(c.from)})</span><br>` +
                `<span style="color:#4caf50;">Δscore ${esc(fmtScore(c.deltaScore))} ± ${esc(fmtSe(c.se, c.seeds))}</span>` +
                ` <span style="color:#888;">· ${deltaCells(c, profitKnown, guessMark)}</span></div>`;
        }
    }

    if (result.combined) {
        const c = result.combined;
        const good = c.deltaScore > 0 && result.reliable !== false;
        body +=
            `<div style="font-size:12px; margin-top:8px; padding-top:6px; border-top:1px solid ${GAME_COLORS.border};">` +
            `<b>All changes together</b> (fresh seeds, ${c.seeds} runs): ` +
            `<span style="color:${good ? '#4caf50' : '#ff9800'};">Δscore ${esc(fmtScore(c.deltaScore))} ± ${esc(fmtSe(c.se, c.seeds))}</span>` +
            ` <span style="color:#888;">· ${deltaCells(c, profitKnown, guessMark)}</span></div>`;
    } else if (changes.length > 0) {
        body +=
            '<div style="font-size:11px; color:#ff9800; margin-top:8px;">Stopped before the all-together check ' +
            'ran; each figure above is from the step that accepted it.</div>';
    }

    if (!profitKnown && result.objective !== 'profit') {
        body +=
            `<div style="font-size:11px; color:#ff9800; margin-top:6px;">Profit/h left out of the score ` +
            `where it could not be counted: ${esc(profitReason)}.</div>`;
    }

    const notPriced = [...new Set((result.notPriced || []).map((t) => t.itemName))];
    if (notPriced.length > 0) {
        body +=
            `<div style="font-size:11px; color:#ff9800; margin-top:6px;">Not tuned: ${esc(notPriced.join(', '))} ` +
            `${notPriced.length === 1 ? 'has' : 'have'} no price, so the gold effect can't be checked.</div>`;
    }

    const unchanged = result.unchanged || [];
    if (unchanged.length > 0) {
        body +=
            `<div style="font-size:11px; color:${GAME_COLORS.textDim}; margin-top:6px;">Kept as is: ` +
            `${esc([...new Set(unchanged.map((t) => t.itemName))].join(', '))}.</div>`;
    }
    if (unused.length > 0) {
        body +=
            `<div style="font-size:11px; color:${GAME_COLORS.textDim}; margin-top:4px;" title="Their triggers were never checked in ` +
            `the baseline runs: the ability or food never came off cooldown at a moment it was looked at, so no ` +
            `threshold could have changed anything.">Not used in this fight: ` +
            `${esc([...new Set(unused.map((t) => t.itemName))].join(', '))}.</div>`;
    }

    body += conditionResultsHtml(result.conditions, gameData);

    body +=
        `<div style="font-size:11px; color:${GAME_COLORS.textDim}; margin-top:6px;">` +
        `${esc(objectiveFooterText(result.objective, { dungeon: Boolean(result.dungeon) }))} ` +
        `A change is kept only when it clears a 95% test on seeds that did not pick it, and gains at least ${esc(result.minGain ?? MIN_GAIN)} points. ` +
        `${esc(result.simCount)} sims${
            result.conditionSimCount ? ` (${esc(result.conditionSimCount)} of them for the condition search)` : ''
        }${result.stopped ? ' (stopped early, showing what was accepted)' : ''}. ` +
        `The userscript never changes triggers in the game; enter these by hand.</div>`;

    body += applyBarHtml(result, canApply) + fineTuneSlot(result);
    body += chatBar();
    if (verify) body += triggerVerifyHtml(result, { canVerify: Boolean(verify.canVerify), cached });
    return wrap(body);
}
