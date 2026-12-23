/**
 * The weighted comparison table at the top of a Compare zones view (#547). Pure HTML from a
 * {@link combineZoneUpgrades} result: the screen wires the objective select and redraws on a weight change.
 *
 * @module multi-zone-view
 */

import { GAME_COLORS } from '../../utils/game-look.js';
import { formatKMB } from '../../utils/formatters.js';
import { ZONE_OBJECTIVES } from './multi-zone-upgrades.js';
import { partialCostMarkHtml } from './cost-basis-text.js';
import { simName } from './test-rules.js';
import { formatShortHours } from './early-stop.js';

/**
 * @param {*} value
 * @returns {string}
 */
function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Hours as the upgrade table's Repay column writes them.
 * @param {number|null} h
 * @returns {string}
 */
function hoursText(h) {
    if (h == null || !Number.isFinite(h)) return '—';
    if (h <= 0) return 'free';
    if (h < 24) return `${h.toFixed(1)}h`;
    const days = h / 24;
    return days < 90 ? `${days.toFixed(1)}d` : `${(days / 30.44).toFixed(1)}mo`;
}

/**
 * A signed rate: "+1.2K", "−300", "0".
 * @param {number} n
 * @returns {string}
 */
function signed(n) {
    return (n > 0 ? '+' : n < 0 ? '−' : '') + formatKMB(Math.abs(n));
}

/** Why a row has no rank, as its note says it. */
const STATUS_TEXT = {
    noise: 'within noise',
    swap: 'swap, not ranked',
    unpriced: 'a running cost is unpriced: the profit gain is a ceiling',
    refuted: 'Verify did not confirm it in a zone',
    worse: 'worse overall',
    'unknown-cost': 'no purchase price to rank on',
};

/**
 * The "~" in front of a profit gain that rests on a running cost priced from the game's market value (an empty
 * order book), as the zone's own table marks it.
 * @param {string[]} hrids - The estimated items
 * @returns {string} HTML, '' when none
 */
function estimatedMark(hrids) {
    if (!hrids?.length) return '';
    const names = hrids.map((hrid) => simName(hrid) || String(hrid)).join(', ');
    const title = `Estimated: ${names} priced from the game's market value (no order book), not a market quote.`;
    return `<span data-cost-estimated style="color:#e8a87c;" title="${esc(title)}">~</span>`;
}

/**
 * A cost-derived figure marked when the cost is a floor or a guess; a dash or an unknown is no figure and stays bare.
 * @param {Object} row - A combined row
 * @param {string} text
 * @returns {string}
 */
function markCost(row, text) {
    return text === '—' || text === '?' || text === '∞' ? text : partialCostMarkHtml(row, text);
}

/**
 * The # cell: the rank, or for a row left out of the ranking a dash whose hover says why (a scroll or community
 * buff has no purchase price to rank on, so it is never ranked however large its gain).
 * @param {Object} row - A combined row
 * @param {string} dim - The muted text color
 * @returns {string}
 */
function rankCell(row, dim) {
    if (row.rank != null) return `<td data-zones-rank style="padding:3px 6px; color:${dim};">${row.rank}</td>`;
    let why = STATUS_TEXT[row.status] || '';
    if (row.status === 'incomplete') {
        why = row.missing.length ? `not measured in ${row.missing.join(', ')}` : 'a zone with a share did not finish';
    }
    return (
        `<td data-zones-rank style="padding:3px 6px; color:${dim};"` +
        (why ? ` title="Not ranked: ${esc(why)}"` : '') +
        `>${why ? '–' : ''}</td>`
    );
}

/**
 * The note under a row's name: why it is unranked, where it loses, a cost read at different prices.
 * @param {Object} row - A combined row
 * @returns {string[]}
 */
export function zoneRowNotes(row) {
    let status = '';
    const unknown = row.status === 'unpriced' && row.weighted?.unknown;
    if (row.status === 'incomplete') {
        status = row.missing.length
            ? `not measured in ${row.missing.join(', ')}`
            : 'not ranked: a zone with a share did not finish';
    } else if (unknown) status = 'the replaced drink has no price: the profit gain is unknown';
    else if (row.status !== 'ranked') status = STATUS_TEXT[row.status] || '';
    return [
        status,
        row.regressions.length ? `loses in ${row.regressions.join(', ')}` : '',
        row.costDiffers ? 'priced differently in each zone run: the highest is used' : '',
    ].filter(Boolean);
}

/**
 * @param {{entries: Array<{label: string}>, pricesMixed?: boolean}} run - The Compare zones run (entries in zone
 *   order); `pricesMixed` when its zones were not all priced at one moment
 * @param {Object} combined - From `combineZoneUpgrades`
 * @param {string} objective - A ZONE_OBJECTIVES key
 * @returns {string}
 */
export function zonesCombinedHtml(run, combined, objective) {
    const dim = GAME_COLORS.textDim;
    const cell = 'padding:3px 6px; text-align:right;';
    const selectStyle =
        `background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; ` +
        'border-radius:4px; padding:2px 4px; font-size:12px;';
    const objectiveSelect =
        `<select class="toolasha-select" data-zones-objective style="${selectStyle}">` +
        Object.entries(ZONE_OBJECTIVES)
            .map(([key, o]) => `<option value="${key}"${key === objective ? ' selected' : ''}>${esc(o.label)}</option>`)
            .join('') +
        `</select>`;
    const shares = combined.percents
        ? run.entries.map((e, i) => `${e.label} ${combined.percents[i]}%`).join(' · ')
        : 'every share is 0';
    let html =
        `<div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; margin:0 0 6px; font-size:12px;">` +
        `<b style="color:#e0e0e0;">Weighted across zones</b>${objectiveSelect}` +
        `<span data-zones-shares style="color:${dim}; font-size:11px;">${esc(shares)}</span></div>`;
    if (!combined.weights) {
        html +=
            `<div data-zones-warning style="color:#e8a87c; font-size:11px; margin:0 0 6px;">` +
            `Give at least one zone a share above 0 to combine them.</div>`;
    } else if (!combined.complete) {
        html +=
            `<div data-zones-warning style="color:#e8a87c; font-size:11px; margin:0 0 6px;">No weighted figures: ` +
            `${esc(combined.unfinished.join(', '))} did not finish, and a zone that did not finish is never counted ` +
            `as no gain. Run again to finish it, or set its share to 0.</div>`;
    }
    if (run.pricesMixed) {
        html +=
            `<div data-zones-prices-mixed style="color:#e8a87c; font-size:11px; margin:0 0 6px;">Prices changed ` +
            `while the zones were measured, so they are priced at different moments. Analyze again, with ` +
            `Measure all again ticked, for one price basis.</div>`;
    }
    const profit = objective === 'profit';
    const zoneHead = run.entries
        .map(
            (e, i) =>
                `<th style="${cell}" title="${esc(e.label)}: the gain against this zone's own baseline">${esc(e.label)}` +
                (combined.percents
                    ? ` <span style="color:${dim}; font-weight:400;">${combined.percents[i]}%</span>`
                    : '') +
                `</th>`
        )
        .join('');
    const rowsHtml = combined.rows
        .map((r) => {
            const zoneCells = r.zones
                .map((z) => {
                    if (!z.present) return `<td style="${cell} color:${dim};">—</td>`;
                    const color = z.regression ? '#f44336' : z.significant && z.gain > 0 ? '#7fbf7f' : dim;
                    const short = z.stoppedEarly
                        ? `. Ruled out early in this zone after a ${formatShortHours(z.stoppedEarly.hours)}h quick run, not the full hours`
                        : '';
                    const title =
                        (z.significant ? 'Clears the noise in this zone' : 'Within the noise in this zone') + short;
                    // A gain against a baseline whose replaced drink has no price is not a figure
                    if (z.unknown) {
                        return (
                            `<td data-zone-cell data-zone-unknown style="${cell} color:#ff9800;" ` +
                            `title="The replaced drink has no price in this zone's baseline">Unknown*</td>`
                        );
                    }
                    return (
                        `<td data-zone-cell style="${cell} color:${color};" title="${title}">` +
                        `${estimatedMark(z.estimated)}${signed(z.gain)}/h${z.unpriced ? '*' : ''}${z.regression ? ' ▼' : ''}` +
                        `${z.stoppedEarly ? '<span data-zone-stopped-early> †</span>' : ''}</td>`
                    );
                })
                .join('');
            const w = r.weighted;
            let gainColor = dim;
            if (w?.significant) gainColor = w.gain > 0 ? '#7fbf7f' : '#f44336';
            const notes = zoneRowNotes(r);
            const noteColor = r.regressions.length ? '#e8a87c' : dim;
            return (
                `<tr data-zones-row="${esc(r.key)}" data-zones-status="${r.status}" style="border-top:1px solid #222;">` +
                rankCell(r, dim) +
                `<td style="padding:3px 6px;">${esc(r.description)}` +
                (notes.length
                    ? `<div style="font-size:10px; color:${noteColor};">${esc(notes.join(' · '))}</div>`
                    : '') +
                `</td>` +
                // A cost with part of it left out or guessed says so, and so does every figure built on it
                `<td style="${cell}">${r.cost == null ? '?' : partialCostMarkHtml(r, formatKMB(r.cost))}</td>` +
                zoneCells +
                `<td data-zones-weighted style="${cell} font-weight:700; color:${w?.unknown ? '#ff9800' : gainColor};">` +
                `${!w ? '—' : w.unknown ? 'Unknown' : estimatedMark(w.estimated) + signed(w.gain) + '/h'}</td>` +
                `<td style="${cell} color:${gainColor};">${w && !w.unknown ? `${w.pct >= 0 ? '+' : ''}${w.pct.toFixed(2)}%` : '—'}</td>` +
                (profit
                    ? `<td data-zones-repay style="${cell}">${w ? markCost(r, hoursText(w.repayHours)) : '—'}</td>`
                    : '') +
                `<td data-zones-goldper style="${cell}">` +
                `${w && Number.isFinite(w.goldPer) ? partialCostMarkHtml(r, formatKMB(w.goldPer)) : '—'}</td>` +
                `</tr>`
            );
        })
        .join('');
    const empty = `<tr><td colspan="99" style="padding:6px; color:${dim};">No upgrades measured.</td></tr>`;
    html +=
        `<div style="max-height:360px; overflow:auto; border:1px solid ${GAME_COLORS.border}; border-radius:5px;">` +
        `<table style="width:100%; border-collapse:collapse; font-size:12px; color:#e0e0e0;">` +
        `<thead style="position:sticky; top:0; background:${GAME_COLORS.raised};"><tr>` +
        `<th style="padding:3px 6px;">#</th><th style="padding:3px 6px; text-align:left;">Upgrade</th>` +
        `<th style="${cell}" title="Bought once, so counted once however many zones it is measured in">Cost</th>` +
        zoneHead +
        `<th style="${cell}" title="Each zone's gain times its share of play time, added up">Weighted</th>` +
        `<th style="${cell}" title="The weighted gain against the weighted baseline rate. Percentages are never ` +
        `averaged: the baselines are weighted too, so when one zone earns far more per hour than the other, Δ% ` +
        `stays near that zone's own percent as the shares move, while Weighted moves with them">Δ%</th>` +
        (profit
            ? `<th style="${cell}" title="How long the weighted extra profit takes to earn the cost back">Repay</th>`
            : '') +
        `<th style="${cell}" title="Cost per 0.01% of weighted gain; lower is better. Shown only for a gain that ` +
        `clears the noise">Gold/0.01%</th>` +
        `</tr></thead><tbody>${rowsHtml || empty}</tbody></table></div>` +
        `<div style="font-size:10px; color:${dim}; margin-top:4px;">Each zone is measured against its own baseline. ` +
        `The zones' noise is added up rather than treated as independent, so a weighted gain is only called real ` +
        `when it clears the larger error. ▼ marks a loss that clears the noise in that zone; * an unpriced running ` +
        `cost; ~ a running cost priced from the game's market value; † ruled out early (a quick run). A Verify that does not confirm a row in a zone below takes it out of the ranking; Verify, baskets ` +
        `and Apply act on one zone at a time.</div>`;
    return html;
}
