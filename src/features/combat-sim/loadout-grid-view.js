/**
 * Drawing for the loadouts by planets grid: the loadout ticks on Configure and
 * the grid on Results. The caller passes the markup it owns (badges, profit
 * marks); nothing here reads the panel.
 */

import { formatKMB } from '../../utils/formatters.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { exactTitleAttr } from './short-count.js';

const escape = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

/** The planet column stays put while the loadouts scroll sideways, in a narrow desktop panel as on a phone */
const PINNED = `position:sticky; left:0; z-index:1; background:${GAME_COLORS.background}; text-align:left;`;

const EMPTY_CELL = {
    'not-run': ['not run', 'The run was cancelled before this loadout.'],
    gone: ['deleted', 'This loadout was deleted or could not be found when the run started.'],
    unavailable: ['not run', 'This loadout uses something this game data lacks.'],
    error: ['failed', 'The sweep for this loadout failed.'],
    failed: ['failed', 'This zone failed to simulate.'],
    'no-result': ['—', 'No result for this zone.'],
    'no-price': ['no price', 'Nothing here could be priced, so there is no profit figure.'],
};

/**
 * The loadout ticks.
 * @param {HTMLElement} el
 * @param {Object} options
 * @param {Array<{id: string, name: string, label?: string, checked: boolean, gone?: boolean}>} options.loadouts
 * @param {string} [options.disabledReason] - When set the ticks are grayed, with the reason under them
 * @param {(id: string, name: string, checked: boolean) => void} options.onToggle
 */
export function renderLoadoutTicks(el, { loadouts, disabledReason = '', onToggle }) {
    const boxes = loadouts
        .map(
            (loadout) =>
                `<label style="display:flex; align-items:center; gap:4px; color:#ccc; cursor:pointer;` +
                `${disabledReason ? ' opacity:0.45;' : ''}">` +
                `<input type="checkbox" data-grid-loadout="${escape(loadout.id)}" style="margin:0; cursor:pointer;"` +
                `${loadout.checked ? ' checked' : ''}${disabledReason ? ' disabled' : ''}>` +
                `${escape(loadout.label || loadout.name)}${loadout.gone ? ' (deleted)' : ''}</label>`
        )
        .join('');
    // Visible, not a hover title: touch screens have no hover
    const hint = disabledReason
        ? `Comparing loadouts is ${disabledReason}.`
        : 'Tick loadouts to sim the zones with each and compare them. Tick none for the usual All Zones table.';
    el.innerHTML =
        `<span style="color:#888;">Loadouts</span>${boxes}` +
        `<span data-grid-hint style="flex-basis:100%; color:#888;">${escape(hint)}</span>`;
    el.querySelectorAll('[data-grid-loadout]').forEach((box) => {
        box.addEventListener('change', () => {
            const loadout = loadouts.find((l) => l.id === box.dataset.gridLoadout);
            onToggle(loadout.id, loadout.name, box.checked);
        });
    });
}

function cellHtml(cell, { column, index, zoneName, measure, markHtml }) {
    const base = 'padding:2px 4px; font-size:10px; white-space:nowrap; text-align:right;';
    if (cell.kind !== 'ok') {
        const [text, why] = EMPTY_CELL[cell.kind] || EMPTY_CELL['no-result'];
        const color = cell.kind === 'failed' || cell.kind === 'error' ? '#f44336' : '#777';
        const detail = (cell.kind === 'error' || cell.kind === 'unavailable') && column.note ? ` ${column.note}` : '';
        return `<td data-grid-empty="${cell.kind}" style="${base} color:${color};" title="${escape(why + detail)}">${text}</td>`;
    }

    const { figures } = cell;
    const dies = figures.deathsPerHour > 0;
    const notes = [`${column.label} · ${zoneName} T${cell.tier}. Click for this run's full results.`];
    if (dies) notes.push(`Dies ${figures.deathsPerHour.toFixed(2)} times an hour.`);
    if (cell.skipped) notes.push(`${cell.skipped} tier(s) skipped as worse.`);
    if (cell.failed) notes.push(`${cell.failed} tier(s) failed to simulate.`);
    if (cell.unfigured) notes.push(`${cell.unfigured} tier(s) had no price and are not ranked.`);

    const color = cell.best ? '#4caf50' : measure === 'profit' && cell.value < 0 ? '#f44336' : '#e0e0e0';
    const value = `${measure === 'profit' ? markHtml(figures) : ''}${formatKMB(Math.round(cell.value))}`;
    const failedMark = cell.failed ? ' <span data-grid-partial style="color:#ffb74d;">!</span>' : '';
    const deaths = dies
        ? ` <span data-grid-dies style="color:#f44336;">dies ${figures.deathsPerHour.toFixed(2)}/h</span>`
        : '';
    return (
        `<td style="${base}"${exactTitleAttr(cell.value)}>` +
        `<button type="button" data-grid-open data-col="${index}" data-zone="${escape(cell.entry.zoneHrid)}" data-tier="${cell.tier}" ` +
        `title="${escape(notes.join(' '))}" style="background:none; border:none; padding:0; cursor:pointer; ` +
        `font:inherit; color:${color};${cell.best ? ' font-weight:600;' : ''}">` +
        `${value} <span style="color:#888;">T${cell.tier}</span>` +
        `${cell.best ? ' <span data-grid-best>★</span>' : ''}${failedMark}${deaths}</button></td>`
    );
}

/**
 * The grid.
 * @param {HTMLElement} container
 * @param {Object} options
 * @param {Array<{label: string, note?: string}>} options.columns
 * @param {Array<{zone: Object, cells: Object[]}>} options.rows - From `buildGrid`
 * @param {'xp'|'profit'} options.measure
 * @param {string} [options.headerHtml] - Badges and notes above the grid
 * @param {boolean} [options.dungeonsLeftOut] - The sweep asked for dungeons, which the grid does not run
 * @param {boolean} [options.maxTierFood] - The runs swapped each loadout's food
 * @param {(zone: Object) => string} options.zoneHtml
 * @param {(figures: Object) => string} options.markHtml - The qualifier in front of a profit figure
 * @param {(measure: string) => void} options.onShow
 * @param {(column: number, zoneHrid: string, tier: number) => void} options.onOpen
 */
export function renderLoadoutGrid(
    container,
    {
        columns,
        rows,
        measure,
        headerHtml = '',
        dungeonsLeftOut = false,
        maxTierFood = false,
        zoneHtml,
        markHtml,
        onShow,
        onOpen,
    }
) {
    const th = 'padding:3px 4px; font-size:10px; font-weight:600; color:#888; border-bottom:1px solid #333;';
    const heads = columns
        .map((column) => {
            const note = column.note
                ? `<div data-grid-note style="color:#ffb74d; font-weight:400;" title="${escape(column.note)}">` +
                  `${escape(column.note)}</div>`
                : '';
            return `<th style="${th} text-align:right;">${escape(column.label)}${note}</th>`;
        })
        .join('');
    const body = rows
        .map((row, rowIndex) => {
            const stripe = rowIndex % 2 ? ' background:rgba(255,255,255,0.02);' : '';
            const cells = row.cells
                .map((cell, index) =>
                    cellHtml(cell, { column: columns[index], index, zoneName: row.zone.name, measure, markHtml })
                )
                .join('');
            return (
                `<tr style="border-bottom:1px solid #1a1a1a;${stripe}">` +
                `<td style="padding:2px 4px; font-size:10px; color:#e0e0e0; white-space:nowrap; ${PINNED}">` +
                `${zoneHtml(row.zone)}</td>${cells}</tr>`
            );
        })
        .join('');
    const options = [
        ['xp', 'XP/hr'],
        ['profit', 'Profit/day'],
    ]
        .map(([key, label]) => `<option value="${key}"${key === measure ? ' selected' : ''}>${label}</option>`)
        .join('');

    const partial = rows.some((row) => row.cells.some((cell) => cell.kind === 'ok' && cell.failed));
    const foot = [
        'Gear, abilities, food, drinks and talismans: each loadout (blank gear and talisman slots keep what you ' +
            `wear; ability levels are your current ones${maxTierFood ? '; max-tier food then swaps the food' : ''}). ` +
            'Levels, house and buffs: Configure (community buffs: the game).',
        partial ? '! = a tier failed to simulate there, so a better one may be missing.' : '',
        dungeonsLeftOut ? 'Dungeons are left out of this grid.' : '',
    ]
        .filter(Boolean)
        .map((line) => `<div>${line}</div>`)
        .join('');

    container.innerHTML = `
        ${headerHtml}
        <div style="display:flex; align-items:center; gap:6px; font-size:11px; color:#888; padding:0 0 6px 2px;">
            <label for="mwi-csim-grid-show">Show</label>
            <select id="mwi-csim-grid-show" style="background:#1a1a1a; color:#e0e0e0; border:1px solid #444; border-radius:4px; font-size:11px;">${options}</select>
            ${columns.length > 1 ? '<span>★ best in that zone</span>' : ''}
        </div>
        <div class="mwi-utable-wrap" data-grid-wrap style="overflow-x:auto;">
            <table style="width:100%; border-collapse:collapse; min-width:${140 + columns.length * 110}px;">
                <thead><tr><th style="${th} ${PINNED}">Planet</th>${heads}</tr></thead>
                <tbody>${body}</tbody>
            </table>
        </div>
        <div data-grid-foot style="font-size:10px; color:#888; padding:4px 0 0 2px;">${foot}</div>
    `;
    container.querySelector('#mwi-csim-grid-show').addEventListener('change', (event) => onShow(event.target.value));
    container.querySelectorAll('[data-grid-open]').forEach((button) => {
        button.addEventListener('click', () =>
            onOpen(Number(button.dataset.col), button.dataset.zone, Number(button.dataset.tier))
        );
    });
}
