/**
 * What the Lab Sim's Run tab draws, as HTML strings. It reads figures and writes text; it decides nothing.
 */

import engine from '../combat/labyrinth-run-engine.js';
import { formatKMB } from '../../utils/formatters.js';
import { GAME_COLORS } from '../../utils/game-look.js';

const DIM = GAME_COLORS.textDim;
const WARN = '#e0a84a';

export const escapeHtml = (value) =>
    String(value ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );

const line = (text, style = '') => `<div style="margin:2px 0; ${style}">${text}</div>`;
const note = (text) => line(escapeHtml(text), `color:${DIM}; font-size:11px;`);
const warn = (text) => line(escapeHtml(text), `color:${WARN};`);

/** "a-b", one figure when both ends agree, "unknown" without one */
const rangeText = (range, format = (v) => String(Math.round(v))) => {
    if (!range || range.low === null || range.high === null) return 'unknown';
    const low = format(range.low);
    const high = format(range.high);
    return low === high ? low : `${low}-${high}`;
};

const hoursText = (value) => (value < 10 ? value.toFixed(1) : String(Math.round(value)));

const pct = (share) => `${share > 0 && share < 0.01 ? '<1' : Math.round(share * 100)}%`;

/** The setup line at the top of a result */
function setupLine(inputs, crates) {
    const tiers = [crates.tea, crates.coffee, crates.food].map(
        (hrid) => /\/(basic|advanced|expert)_/.exec(hrid)?.[1] ?? 'no'
    );
    const crateText =
        tiers.every((tier) => tier === tiers[0]) && tiers[0] !== 'no'
            ? `${tiers[0]} crates`
            : tiers.every((tier) => tier === 'no')
              ? 'no crates'
              : `${tiers[0]} tea, ${tiers[1]} coffee, ${tiers[2]} food crates`;
    const { torch, shroud, beacon } = inputs.supplies;
    return `Setup: your loadouts, ${crateText}, ${torch} torches, ${shroud} shrouds, ${beacon} beacons`;
}

/** The measured runs' floors, or why the forecast is not checked against them */
function calibrationLine(check, depth, against) {
    if (check.status === 'off') return warn('Not checked against your runs: the labyrinth run ledger is off.');
    if (check.status === 'failed') {
        return warn('Not checked against your runs: your recorded runs could not be read.');
    }
    const floors = check.floors.join(', ');
    if (!check.checked) {
        const seen = check.floors.length
            ? ` (${check.floors.length} measured run${check.floors.length === 1 ? '' : 's'} so far, ${floors}; 3 are needed)`
            : ' (no measured runs yet; 3 are needed)';
        return warn(`Not checked against your runs${seen}.`);
    }
    if (against?.cannotTell) {
        return warn(
            `Not checked against your runs: ${against.cannotTell} of your last runs ended short of this forecast with supplies left, and the record cannot tell whether you left them by hand.`
        );
    }
    return line(
        `Your last ${check.floors.length} measured runs ended on floors ${escapeHtml(floors)}; this forecast says ${rangeText(depth)}.`
    );
}

const costText = (result) => {
    if (result.cost.mid === null) {
        const kinds = result.unpriced.join(', ');
        return `unknown${kinds ? ` (no price for ${kinds})` : ''}`;
    }
    return `${formatKMB(result.cost.mid)} (${rangeText(result.cost, (v) => formatKMB(v))})`;
};

function endsLine(result) {
    const parts = Object.entries(result.endedBy).map(([why, share]) => {
        const end = engine.RUN_ENDS[why];
        return `${end.cut ? 'forecast stops: ' : ''}${end.text} ${pct(share)}`;
    });
    return `Ends: ${escapeHtml(parts.join(', '))}`;
}

/** The fields the forecast was run with */
function settingsLine({ walk, rushFloor, pathPct, hoursLimit, hoursIgnored }) {
    const hours =
        hoursLimit !== null
            ? `stop after ${hoursLimit} h`
            : hoursIgnored !== null && hoursIgnored !== undefined
              ? `no hours limit (${hoursIgnored} is not a number of hours above 0)`
              : 'no hours limit';
    const how = walk === 'automation' ? 'automation only' : 'automation, then Next';
    return `Settings: ${how}, rush to floor ${rushFloor ?? 'unknown'}, give up under ${pathPct}%, ${hours}`;
}

/**
 * The forecast block.
 * @param {Object} view - `{ inputs, chosen, crates, result, check, against, mismatches, notices }`
 */
export function forecastHtml({ inputs, chosen, crates, result, check, against, mismatches, notices = [] }) {
    const parts = [note(setupLine(inputs, crates)), note(settingsLine(chosen))];
    if (inputs.notOwned?.length) {
        parts.push(warn(`Not in your inventory, so counted as not taken in: ${inputs.notOwned.join(', ')}.`));
    }
    for (const notice of notices) parts.push(warn(notice));
    const runs = result.runs;
    if (result.stopped) parts.push(warn(`Stopped after ${runs} runs, so the ranges are not steady.`));
    else if (!result.steady) parts.push(warn(`${runs} runs is too few for a steady range.`));
    const atLeast = result.cutShare > 0 ? 'at least ' : '';
    const often = result.depthShares[0]?.value;
    parts.push(
        line(
            `<b>Floors ${atLeast}${rangeText(result.depth)}</b>${often ? ` (most often ${often})` : ''}, ${runs} simulated runs`
        )
    );
    if (result.cutShare > 0) {
        parts.push(
            warn(`${pct(result.cutShare)} of runs could not be followed to their end, so these figures are "at least".`)
        );
    }
    parts.push(calibrationLine(check, result.depth, against));
    const chests = `Boxes ${rangeText(result.boxes)}, Chests ${rangeText(result.chests)}`;
    const runes = result.purityRunes.high > 0 ? `, Purity Runes ${rangeText(result.purityRunes)}` : '';
    parts.push(
        line(
            `Tokens ${rangeText(result.tokens)}, ${chests}${runes}, ${atLeast || 'about '}${rangeText(result.hours, hoursText)} h`
        )
    );
    const { torch, shroud, beacon } = inputs.supplies;
    parts.push(
        line(
            `Torches ${rangeText(result.torches)} of ${torch}, Shrouds ${rangeText(result.shrouds)} of ${shroud}, ` +
                `Beacons ${rangeText(result.beacons)} of ${beacon}`
        )
    );
    parts.push(line(`Supplies and crates used cost ${escapeHtml(costText(result))}`));
    parts.push(line(endsLine(result)));

    if (result.unjudged.subjects.length) {
        const names = result.unjudged.subjects.map(inputs.nameOf).join(', ');
        parts.push(
            warn(
                `About ${Math.round(result.unjudged.rooms)} rooms a run had no known chance (${names}); the forecast stops where one has to be entered.`
            )
        );
    }
    if (inputs.missingRooms.length) {
        parts.push(warn(`No loadout could be read for: ${inputs.missingRooms.join(', ')}.`));
    }
    if (inputs.lostRooms?.length) {
        parts.push(
            warn(
                `The loadout set for ${inputs.lostRooms.join(', ')} has nothing saved (deleted, or not seen yet): what you wear now is used.`
            )
        );
    }
    if (inputs.wornRooms.length) {
        parts.push(note(`No loadout is set for ${inputs.wornRooms.join(', ')}: what you wear now is used.`));
    }
    for (const miss of mismatches) {
        parts.push(
            warn(
                `${miss.name}: your recorded fights cleared ${pct(miss.observed)} of ${miss.attempts} tries where the sim gave ${pct(miss.expected)} at the time.`
            )
        );
    }
    for (const text of inputs.unmodeled) parts.push(warn(text));
    // Said here whatever else keeps Compare closed
    for (const text of inputs.compareBlocks ?? []) parts.push(warn(text));
    if (inputs.compareBlocks?.length) parts.push(warn('Changes are not compared while these are on.'));
    parts.push(
        note(
            'Checked against only one real run, which its rules were partly fitted on: hours ran long, and tokens and ' +
                'depth came out low. Hours are play time. Boxes and chests can vary more than shown. ' +
                '200 runs are steady to within a floor. Rooms you press on the map yourself are not simulated.'
        )
    );
    return parts.join('');
}

const signed = (value, format) => `${value > 0 ? '+' : ''}${format(value)}`;

const COMPARE_COLUMNS = [
    ['depth', 'Floors', (v) => v.toFixed(1)],
    ['tokens', 'Tokens', (v) => String(Math.round(v))],
    ['torches', 'Torches', (v) => String(Math.round(v))],
    ['cost', 'Cost', (v) => formatKMB(v)],
    ['hours', 'Time (h)', (v) => v.toFixed(1)],
];

function compareRow(row) {
    const cell = (text, extra = '') => `<td style="padding:2px 6px; text-align:right; ${extra}">${text}</td>`;
    const name = `<td style="padding:2px 6px;">${escapeHtml(row.label)}${row.result.cutShare > 0 ? ' *' : ''}</td>`;
    const span = (text) =>
        `<tr>${name}<td colspan="${COMPARE_COLUMNS.length}" style="padding:2px 6px; color:${DIM};">${escapeHtml(text)}</td></tr>`;
    if (!row.judged) {
        return span(
            `too little to judge: ${pct(row.cutShare ?? 0)} of runs could not be followed, or too few runs finished`
        );
    }
    const clear = COMPARE_COLUMNS.filter(([key]) => row.differences[key].clear);
    if (!clear.length) return span('no clear difference');
    const cells = COMPARE_COLUMNS.map(([key, , format]) => {
        const found = row.differences[key];
        if (found.mean === null) return cell('unknown', `color:${DIM};`);
        if (!found.clear) return cell('-', `color:${DIM};`);
        return cell(signed(found.mean, format));
    });
    return `<tr>${name}${cells.join('')}</tr>`;
}

/**
 * The Compare table.
 * @param {Object} view - `{ rows, checked, stopped, skipped }`
 */
export function compareHtml({ rows, checked, stopped, skipped = [] }) {
    const parts = [];
    if (!checked) parts.push(warn('Not checked against your runs.'));
    if (stopped) parts.push(warn('Stopped: the changes not yet played are left out.'));
    for (const text of skipped) parts.push(note(text));
    if (!rows.length) {
        parts.push(note('No change to compare.'));
        return parts.join('');
    }
    const head = COMPARE_COLUMNS.map(([, title]) => `<th style="padding:2px 6px; text-align:right;">${title}</th>`);
    parts.push(
        `<div style="overflow-x:auto;"><table style="border-collapse:collapse; font-size:12px; width:100%;">` +
            `<thead><tr><th style="padding:2px 6px; text-align:left;">Change</th>${head.join('')}</tr></thead>` +
            `<tbody>${rows.map(compareRow).join('')}</tbody></table></div>`
    );
    parts.push(
        note(
            'Each row changes one thing and plays the same floors. "-" is no clear difference. * has runs that ' +
                'could not be followed to the end.'
        )
    );
    return parts.join('');
}

export const messageHtml = (text, warning = true) => (warning ? warn(text) : note(text));
