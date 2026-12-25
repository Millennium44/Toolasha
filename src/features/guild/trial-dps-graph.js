/**
 * The trial damage board's DPS-over-time graph.
 *
 * A trial runs an hour, and the recorder (`guild-trial-recorder.js`) already
 * keeps a reading of the cumulative per-player totals every fifteen seconds for
 * exactly this — its own note calls the snapshots "what make a rate over time".
 * This draws them: the party's rate between consecutive readings, and the
 * leading players' in their own colors, on the trial's watched clock
 * (`seconds`), so a stretch nobody was watching is not drawn as zero damage.
 *
 * ## Tier boundaries
 *
 * A snapshot keeps the fight count and not the tier. Each fight-count change is
 * marked; where the live breakdown was seen changing tier while the board was
 * open, the mark is labelled with the tier it changed to. A mark with no label
 * is a boundary this client did not see the tier of.
 *
 * KikiMeter (ZhuLiMoon, MIT) draws a whole-trial graph from its own 2-second
 * buckets; this one draws from the recorder instead, so it survives the board
 * being closed for most of the trial.
 */

import config from '../../core/config.js';
import { guildTrialRecorder } from './guild-trial-recorder.js';
import { isUnnamedRowName, UNNAMED_ROW_NAME } from './guild-trial-units.js';
import { BOARD_COLORS, boardNoteHTML, escapeText } from '../../utils/damage-board.js';
import { dpsGraphSVG, graphButtonsHTML, PARTY_COLOR } from '../../utils/dps-graph-svg.js';
import { playerColor, resolveRosterColors } from '../../utils/player-colors.js';
import { nameMap } from './name-key.js';

/** Players drawn besides the party; a forty-name trial is unreadable as forty lines */
export const TOP_PLAYERS = 5;

/** A fight-count mark this close to a seen tier change is that change */
const SAME_BOUNDARY_SECONDS = 20;

export const TRIAL_GRAPH_VIEWS = [
    { key: 'shown', label: 'Show' },
    { key: 'hidden', label: 'Hide' },
];

let view = 'shown';

/**
 * Series switched off from the legend: player names, and {@link PARTY_KEY} for the party.
 * Kept for the session only (not persisted), so it survives redraws, tab switches and the board being
 * closed and reopened, and is read by `ratesGraphHTML` (what is drawn and which scales are used) and
 * `wireTrialDpsGraph` (the toggle). A name that is no longer on the chart is harmless.
 */
const hiddenSeries = new Set();

/** The party's key in {@link hiddenSeries}; a leading space cannot be a player's name */
const PARTY_KEY = ' party';

/** Tier changes seen on the live breakdown: `{seconds, tier}` */
let tierMarks = [];
let lastTier = null;
let lastSeconds = null;

/**
 * Note the breakdown's tier, so a boundary can be labelled.
 * @param {Object|null} breakdown - From `guildTrialDamage.breakdown()`
 */
export function noteTrialTier(breakdown) {
    const seconds = Number(breakdown?.seconds);
    if (!Number.isFinite(seconds)) return;
    // The watched clock going backwards is a new trial
    if (lastSeconds !== null && seconds < lastSeconds - 1) {
        tierMarks = [];
        lastTier = null;
    }
    lastSeconds = seconds;

    const tier = breakdown?.tier;
    if (!Number.isFinite(tier) || tier === lastTier) return;
    // The first tier seen is where watching began, not a boundary
    if (lastTier !== null) tierMarks.push({ seconds, tier });
    lastTier = tier;
    if (tierMarks.length > 50) tierMarks.shift();
}

/**
 * The recorder's readings as rates between consecutive readings.
 *
 * @param {Array<Object>} snapshots - `thinBreakdown` snapshots, oldest first
 * @param {Object|null} [breakdown] - The live breakdown, appended as the newest reading
 * @returns {{xs: number[], party: number[], players: Object<string, number[]>, totals: Object<string, number>,
 *   boundaries: number[]}} `xs` are watched seconds at the end of each interval
 */
export function trialRates(snapshots, breakdown = null) {
    const readings = [];
    for (const snapshot of snapshots || []) {
        const seconds = Number(snapshot?.seconds);
        if (!Number.isFinite(seconds)) continue;
        // The recorder's final snapshot restated in the game's whole-trial
        // totals (`reconcileSnapshot`) keeps the watched clock but not the
        // watched damage: diffed against the reading before it, a trial watched
        // from partway through drew everything unwatched as one last spike
        if (snapshot?.basis === 'game') continue;
        // A reading behind the one before it belongs to a trial that ended
        if (readings.length && seconds < readings[readings.length - 1].seconds) readings.length = 0;
        readings.push({ seconds, fights: snapshot.fights, players: snapshot.players || [] });
    }

    const liveSeconds = Number(breakdown?.seconds);
    if (Number.isFinite(liveSeconds) && breakdown?.players?.length) {
        const last = readings[readings.length - 1];
        if (last && liveSeconds < last.seconds) readings.length = 0;
        if (!readings.length || liveSeconds > readings[readings.length - 1].seconds + 1) {
            readings.push({ seconds: liveSeconds, fights: breakdown.fights, players: breakdown.players });
        }
    }

    const out = { xs: [], party: [], players: nameMap(), totals: nameMap(), boundaries: [] };
    const byName = (reading) => {
        const map = new Map();
        for (const row of reading.players) {
            if (!row?.name) continue;
            // The unnamed row's label counts its players, so one more of them would otherwise be a new line
            const name = isUnnamedRowName(row.name) ? UNNAMED_ROW_NAME : row.name;
            map.set(name, (map.get(name) || 0) + (Number(row.damage) || 0));
        }
        return map;
    };
    const sum = (map) => [...map.values()].reduce((total, damage) => total + damage, 0);

    let previous = readings.length ? byName(readings[0]) : null;
    for (let i = 1; i < readings.length; i++) {
        const current = byName(readings[i]);
        const elapsed = readings[i].seconds - readings[i - 1].seconds;
        if (!(elapsed > 0)) {
            previous = current;
            continue;
        }

        const index = out.xs.length;
        out.xs.push(readings[i].seconds);
        // From the whole reading, not the lines below: a name's first reading draws no rate of its own, and
        // damage moving from the unnamed row onto a name is nobody's new damage
        const party = Math.max(0, sum(current) - sum(previous));
        for (const [name, damage] of current) {
            const delta = Math.max(0, damage - (previous.get(name) ?? damage));
            if (!out.players[name]) out.players[name] = new Array(index).fill(0);
            out.players[name].push(delta / elapsed);
            out.totals[name] = damage;
        }
        for (const values of Object.values(out.players)) if (values.length === index) values.push(0);
        out.party.push(party / elapsed);
        if (readings[i].fights !== readings[i - 1].fights) out.boundaries.push(readings[i - 1].seconds);
        previous = current;
    }
    return out;
}

/**
 * The graph section for the trial board.
 * Called on every redraw of the board, whichever tab is showing, so a tier
 * change is noted even while the graph is not on screen.
 *
 * @param {Object|null} breakdown - From `guildTrialDamage.breakdown()`
 * @param {Object} [options] - Context
 * @param {boolean} [options.draw] - Whether the graph is wanted on this tab
 * @param {Object|null} [options.session] - The recorder's session; the live one by default
 * @returns {string} HTML, or '' when not drawn or the setting is off
 */
export function trialDpsGraphHTML(breakdown, { draw = true, session = guildTrialRecorder?.session } = {}) {
    noteTrialTier(breakdown);
    if (!draw || config.getSetting('combatDpsGraph') !== true) return '';

    const buttons = graphButtonsHTML(TRIAL_GRAPH_VIEWS, view, 'data-trial-graph-view');
    if (view === 'hidden') return `<div data-trial-graph style="margin:4px 0;">${buttons}</div>`;

    const rates = trialRates(session?.snapshots, breakdown);
    if (rates.xs.length < 2) {
        return (
            `<div data-trial-graph style="margin:4px 0 6px;">${buttons}` +
            boardNoteHTML(
                session
                    ? 'The graph draws from the trial recorder’s readings, one every fifteen seconds, and appears ' +
                          'once there are a few of them.'
                    : 'The graph draws from the trial recorder, which starts on its own when a trial is watched ' +
                          '(Guild Trials: record automatically) or from the Record button.'
            ) +
            `</div>`
        );
    }

    return `<div data-trial-graph style="margin:4px 0 6px;">${buttons}${ratesGraphHTML(rates, tierMarks)}</div>`;
}

/**
 * The leading players' rates only, for keeping: a saved trial draws the same
 * lines the live board does without carrying sixty players' series.
 *
 * @param {Object} rates - From {@link trialRates}
 * @param {number} [top] - Players kept
 * @returns {Object} `rates` with `players` and `totals` cut to the leaders, and `playerCount` of all of them
 */
export function thinTrialRates(rates, top = TOP_PLAYERS) {
    const ranked = Object.keys(rates?.totals || {}).sort((a, b) => rates.totals[b] - rates.totals[a]);
    const kept = ranked.slice(0, top);
    return {
        xs: [...(rates?.xs || [])],
        party: [...(rates?.party || [])],
        players: Object.fromEntries(kept.map((name) => [name, [...(rates.players[name] || [])]])),
        totals: Object.fromEntries(kept.map((name) => [name, rates.totals[name]])),
        boundaries: [...(rates?.boundaries || [])],
        playerCount: ranked.length,
    };
}

/**
 * Tier changes as the recorder's readings state them.
 *
 * Snapshots carry the tier being fought, so a finished trial's boundaries can
 * all be labelled — including the ones nobody had the board open for.
 *
 * @param {Array<Object>} snapshots - Oldest first
 * @returns {Array<{seconds: number, tier: number}>}
 */
export function snapshotTierMarks(snapshots) {
    let marks = [];
    let previousTier = null;
    let previousSeconds = null;
    for (const snapshot of snapshots || []) {
        const seconds = Number(snapshot?.seconds);
        if (!Number.isFinite(seconds)) continue;
        if (previousSeconds !== null && seconds < previousSeconds) {
            marks = [];
            previousTier = null;
        }
        previousSeconds = seconds;
        const tier = snapshot?.tier;
        if (!Number.isFinite(tier) || tier === previousTier) continue;
        if (previousTier !== null) marks.push({ seconds, tier });
        previousTier = tier;
    }
    return marks;
}

/**
 * A saved trial's graph.
 *
 * @param {Object|null} graph - `{rates, marks}` as `trial-history.js` keeps them
 * @param {Object} [options] - Context
 * @param {boolean} [options.draw] - Whether the graph is wanted on this tab
 * @returns {string} HTML, or '' when not drawn or the setting is off
 */
export function savedTrialGraphHTML(graph, { draw = true } = {}) {
    if (!draw || config.getSetting('combatDpsGraph') !== true) return '';
    const buttons = graphButtonsHTML(TRIAL_GRAPH_VIEWS, view, 'data-trial-graph-view');
    if (view === 'hidden') return `<div data-trial-graph style="margin:4px 0;">${buttons}</div>`;
    if (!(graph?.rates?.xs?.length >= 2)) {
        return (
            `<div data-trial-graph style="margin:4px 0 6px;">${buttons}` +
            boardNoteHTML('No graph was kept for this trial — it draws from the trial recorder’s readings.') +
            `</div>`
        );
    }
    return (
        `<div data-trial-graph style="margin:4px 0 6px;">${buttons}` +
        `${ratesGraphHTML(graph.rates, graph.marks || [])}</div>`
    );
}

/**
 * One legend entry: a button that hides or shows its series.
 * @param {{key: string, color: string, label: string}} entry - The series
 * @returns {string} HTML
 */
function legendChipHTML(entry) {
    const off = hiddenSeries.has(entry.key);
    return (
        `<button data-trial-graph-series="${escapeText(entry.key)}" aria-pressed="${off ? 'false' : 'true'}" ` +
        `style="cursor:pointer; padding:0 5px; border-radius:3px; font-size:9px; line-height:1.5; ` +
        `color:${off ? BOARD_COLORS.dim : entry.color}; background:transparent; ` +
        `border:1px solid ${off ? 'rgba(255,255,255,0.15)' : entry.color};` +
        `${off ? ' text-decoration:line-through; opacity:0.6;' : ''}">${escapeText(entry.label)}</button>`
    );
}

/**
 * The chart and its legend, off rates between readings.
 * @param {Object} rates - From {@link trialRates} or {@link thinTrialRates}
 * @param {Array<{seconds: number, tier: number}>} marks - Tier changes to label
 * @returns {string} HTML
 */
function ratesGraphHTML(rates, marks) {
    const ranked = Object.keys(rates.totals).sort((a, b) => rates.totals[b] - rates.totals[a]);
    const playerCount = Number.isFinite(rates.playerCount) ? rates.playerCount : ranked.length;
    const top = ranked.slice(0, TOP_PLAYERS);
    resolveRosterColors(ranked);
    // Players share the left axis. The party is several times any one of them, so it has its own on the right
    // rather than flattening them
    const series = top.map((name) => ({
        key: name,
        values: rates.players[name],
        color: playerColor(name),
        label: name,
    }));
    const partySeries = { key: PARTY_KEY, values: rates.party, color: PARTY_COLOR, label: 'Party' };
    const lines = series
        .filter((entry) => !hiddenSeries.has(entry.key))
        .map(({ values, color, label }) => ({ values, color, label }))
        .reverse();
    if (!hiddenSeries.has(PARTY_KEY)) {
        lines.push({ values: rates.party, color: PARTY_COLOR, width: 1.4, dash: '5 2', label: 'Party', axis: 'right' });
    }

    const seen = marks || [];
    const labelled = seen.map((mark) => ({ x: mark.seconds, label: `T${mark.tier}` }));
    const unlabelled = (rates.boundaries || [])
        .filter((seconds) => !seen.some((mark) => Math.abs(mark.seconds - seconds) <= SAME_BOUNDARY_SECONDS))
        .map((seconds) => ({ x: seconds }));
    const first = rates.xs[0];
    const last = rates.xs[rates.xs.length - 1];
    const markers = [...labelled, ...unlabelled].filter((mark) => mark.x >= first && mark.x <= last);

    const minutes = (last - first) / 60;
    const step = minutes <= 6 ? 1 : minutes <= 15 ? 2 : minutes <= 30 ? 5 : 10;
    const xTicks = [];
    for (let m = Math.ceil(first / 60 / step) * step; m * 60 <= last; m += step) {
        xTicks.push({ x: m * 60, label: `${m}m` });
    }

    const svg = dpsGraphSVG({ xs: rates.xs, lines, markers, xTicks });
    const chips = [partySeries, ...series].map((entry) => legendChipHTML(entry)).join('');
    const legend =
        `<div style="display:flex; flex-wrap:wrap; gap:3px; margin-top:3px;">${chips}</div>` +
        `<div style="color:${BOARD_COLORS.dim}; font-size:9px; line-height:1.4; margin-top:2px;">` +
        `The dashed white line is the party, on the right-hand scale; the ${Math.min(TOP_PLAYERS, playerCount)} ` +
        `leading players of ${playerCount} are drawn in their own colors on the left-hand one. Click a name to ` +
        'hide or show it; the scales follow what is showing. One point per recorder reading, on the watched ' +
        'clock; dotted verticals are wave or tier changes, labelled where the tier was seen.</div>';
    return `${svg}${legend}`;
}

/**
 * Wire the view buttons after a draw.
 * @param {HTMLElement} body - The board
 * @param {Function} redraw - Draw again
 */
export function wireTrialDpsGraph(body, redraw) {
    body?.querySelectorAll?.('[data-trial-graph-view]').forEach((button) => {
        button.addEventListener('click', () => {
            view = button.dataset.trialGraphView;
            redraw();
        });
    });
    body?.querySelectorAll?.('[data-trial-graph-series]').forEach((button) => {
        button.addEventListener('click', () => {
            const key = button.dataset.trialGraphSeries;
            if (hiddenSeries.has(key)) hiddenSeries.delete(key);
            else hiddenSeries.add(key);
            redraw();
        });
    });
}

/** Back to the opening state — for tests */
export function _resetTrialDpsGraph() {
    view = 'shown';
    hiddenSeries.clear();
    tierMarks = [];
    lastTier = null;
    lastSeconds = null;
}
