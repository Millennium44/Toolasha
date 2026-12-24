/**
 * A ranked per-player board, drawn once and used twice.
 *
 * The trial scoreboard (`guild-trial-scoreboard.js`) had the shape everybody
 * wanted — a headline rate, tabs, and a row per player carrying rank, name,
 * class, figure, rate and a share bar behind it — and it could only ever be
 * opened for a guild trial, because it reads the trial's own attribution
 * modules directly. A normal party fight has the same question and the same
 * numbers available (`damage-tracker.js`, `damage-taken-tracker.js`) and had
 * nowhere to show them.
 *
 * Rather than a second five-hundred-line panel that drifts from the first, the
 * parts that are about *drawing a ranked board* live here and both panels call
 * them. What stays with each panel is what is genuinely its own: where the rows
 * come from, and the paragraph of caveats that explains what the figures are —
 * which is the half a trial and a personal fight disagree about most.
 *
 * ## Why HTML strings rather than elements
 *
 * The trial panel builds its body as one string and assigns it, which is what
 * lets a redraw be a single write rather than a diff. Returning elements here
 * would have meant rewriting that panel's render loop to adopt a shared row —
 * a change to working code in service of new code, which is the trade this was
 * meant to avoid. Nothing user-supplied is interpolated: a name goes through
 * {@link escapeText}, every figure is a number this module formatted, and the
 * class tag arrives as markup its own module already made safe.
 */

import { escapeHtml } from './html-escape.js';
import { formatKMB, formatWithSeparator } from './formatters.js';
import { BUTTON_LOOK, GAME_COLORS } from './game-look.js';

/** The board's ink, matching what the trial panel already drew with */
export const BOARD_COLORS = {
    accent: '#8fd3ff',
    dim: '#9ca3af',
    good: '#4ade80',
    warn: '#f0a830',
};

/** Under this many seconds a per-second figure is one swing's luck; the trackers hold theirs back the same */
export const MIN_RATE_SECONDS = 5;

/**
 * A value over the window, or null while the window is too short to claim a rate.
 * @param {number} value - The figure
 * @param {number} seconds - How long it was measured over
 * @returns {number|null}
 */
export function ratePerSecond(value, seconds) {
    return seconds >= MIN_RATE_SECONDS ? (Number(value) || 0) / seconds : null;
}

/**
 * Rank a tab's rows and work out each one's share.
 *
 * Rows with nothing in them are dropped: a healer with no damage on the damage
 * tab is a zero-length bar and a rank nobody wanted. Pure — it takes numbers
 * and returns numbers, so the arithmetic is tested without a DOM.
 *
 * A row may state its own `perSecond`; when it does not, it is the row's value
 * over the elapsed seconds. The distinction matters because a tracker that
 * refuses to divide before it has enough seconds is saying something ("too
 * early for a rate") that recomputing here would silently overwrite.
 *
 * @param {Array<{name: string, value: number, perSecond?: number|null}>} raw - Unranked rows
 * @param {number} [seconds] - How long the measurement has been running
 * @returns {{rows: Array<Object>, total: number, perSecond: number|null, seconds: number}}
 */
export function rankRows(raw, seconds = 0) {
    const rows = (raw || []).filter((row) => Number(row?.value) > 0).sort((a, b) => Number(b.value) - Number(a.value));
    const total = rows.reduce((sum, row) => sum + Number(row.value), 0);

    return {
        rows: rows.map((row, position) => ({
            ...row,
            value: Number(row.value),
            rank: position + 1,
            perSecond: row.perSecond === undefined ? ratePerSecond(row.value, seconds) : row.perSecond,
            share: total > 0 ? (Number(row.value) / total) * 100 : null,
        })),
        total,
        perSecond: ratePerSecond(total, seconds),
        seconds,
    };
}

/**
 * The board's headline: one big figure, what it is, and a total off to the side.
 *
 * `right` takes a number to format or a string to print as given — "3/5
 * builds" is not a quantity and would be wrong rounded. `prefix` is for the
 * tilde an estimate carries, which has to sit against the digits rather than
 * being folded into the label.
 *
 * @param {Object} head - What it says
 * @param {number|null} head.value - The big figure, or null for a dash
 * @param {string} head.label - What the figure is
 * @param {number|string|null} [head.right] - The secondary figure, right-aligned
 * @param {string} [head.prefix] - Sits against the big figure
 * @param {string} [head.color] - Ink for the big figure
 * @param {string} [head.rightColor] - Ink for the secondary figure
 * @returns {string} HTML
 */
export function boardHeadHTML({
    value,
    label,
    right = null,
    prefix = '',
    color = BOARD_COLORS.accent,
    rightColor,
} = {}) {
    const figure = value === null || value === undefined ? '—' : `${prefix}${formatKMB(Math.round(value))}`;
    const aside =
        right === null || right === undefined
            ? ''
            : `<span style="margin-left:auto; color:${rightColor || BOARD_COLORS.good}; font-weight:600;">` +
              `${typeof right === 'number' ? formatKMB(Math.round(right)) : escapeText(right)}</span>`;

    return (
        `<div style="display:flex; align-items:baseline; gap:10px; margin-bottom:2px;">` +
        `<span style="font-size:20px; font-weight:700; color:${color};">${figure}</span>` +
        `<span style="color:${BOARD_COLORS.dim};">${escapeText(label)}</span>${aside}</div>`
    );
}

/**
 * The tab strip. Each button carries `data-tab`, which is what the caller binds.
 *
 * @param {Array<{key: string, label: string}>} tabs - In display order
 * @param {string} active - The key currently shown
 * @returns {string} HTML
 */
export function boardTabsHTML(tabs, active) {
    const { dim } = BOARD_COLORS;
    return (
        `<div style="display:flex; gap:6px; margin:6px 0;">` +
        (tabs || [])
            .map((entry) => {
                const on = entry.key === active;
                return (
                    `<button data-tab="${escapeText(entry.key)}" style="flex:1; cursor:pointer; padding:3px 0;` +
                    `border:1px solid ${on ? BUTTON_LOOK.primary.rest : GAME_COLORS.border};` +
                    `border-radius:4px; background:${on ? BUTTON_LOOK.primary.rest : 'transparent'};` +
                    `color:${on ? GAME_COLORS.text : dim}; font-size:11px;">${escapeText(entry.label)}</button>`
                );
            })
            .join('') +
        `</div>`
    );
}

/**
 * One ranked row, with its share drawn as the bar behind it.
 *
 * Every optional field degrades to nothing rather than to a placeholder, which
 * is what lets one row serve two panels that know different amounts about a
 * player:
 *
 * - `value === null` means an **estimate** — there is no elapsed fight to have
 *   accumulated a total, so the rate is the whole figure and carries a tilde
 *   rather than being read as a measurement.
 * - `measured === false` marks a row folded in beside one the game streamed
 *   counters for. A table that does not say so is claiming both.
 * - `measuredValue` puts the plugin's own live figure next to an authoritative
 *   one, with the gap between them — both halves of the comparison, on screen.
 *
 * - `detail` is a short extra reading for the sub-line ("4 kills"), escaped.
 *
 * @param {Object} row - From {@link rankRows}
 * @param {Object} [options] - Drawing options
 * @param {string} [options.color] - Bar and figure ink
 * @param {string} [options.tagHTML] - A class marker to sit after the name
 * @returns {string} HTML
 */
export function boardRowHTML(row, { color = BOARD_COLORS.accent, tagHTML = '' } = {}) {
    const { dim } = BOARD_COLORS;
    const width = Math.max(2, Math.min(100, row?.share ?? 0));
    const rate = row?.perSecond === null || row?.perSecond === undefined ? '—' : formatKMB(Math.round(row.perSecond));

    const estimated = row?.value === null || row?.value === undefined;
    const figure = estimated ? `~${rate}/s` : formatKMB(Math.round(row.value));
    const label = estimated ? 'estimated' : row?.measured === false ? `${rate}/s · partial` : `${rate}/s`;

    let comparison = '';
    if (row?.measuredValue !== null && row?.measuredValue !== undefined) {
        const measured = formatKMB(Math.round(row.measuredValue));
        comparison =
            row.measuredDeltaPct === null || row.measuredDeltaPct === undefined
                ? ` · meas ${measured}`
                : ` · meas ${measured} · ${row.measuredDeltaPct >= 0 ? '+' : '−'}${Math.abs(row.measuredDeltaPct).toFixed(0)}%`;
    }

    return (
        `<div style="position:relative; margin:3px 0; padding:3px 6px; border-radius:3px;` +
        `background:linear-gradient(to right, ${color}44 ${width}%, rgba(255,255,255,0.04) ${width}%);">` +
        `<div style="display:flex; gap:6px; align-items:baseline;">` +
        `<span style="color:${dim}; width:14px;">${row?.rank ?? ''}</span>` +
        `<span style="font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">` +
        `${escapeText(row?.name || '')}</span>` +
        tagHTML +
        `<span style="margin-left:auto; color:${color}; font-weight:600;">${figure}</span>` +
        `</div>` +
        `<div style="display:flex; gap:6px; color:${dim}; font-size:10px;">` +
        `<span title="${row?.rateNote ? `${escapeText(row.rateNote)}&#10;&#10;` : ''}meas: what the plugin's own live stream measured for this player, and how far that ran from the game's reported figure">${label}${comparison}` +
        `${row?.detail ? ` · ${escapeText(row.detail)}` : ''}</span>` +
        `<span style="margin-left:auto;">${row?.share === null || row?.share === undefined ? '—' : `${row.share.toFixed(1)}%`}</span>` +
        `</div></div>`
    );
}

/**
 * A paragraph of explanation under the tabs, in one of three voices.
 *
 * @param {string} text - What to say
 * @param {Object} [options] - How to say it
 * @param {string} [options.color] - Ink
 * @param {boolean} [options.strong] - Whether this is the headline claim about the figures
 * @returns {string} HTML
 */
export function boardNoteHTML(text, { color = BOARD_COLORS.dim, strong = false } = {}) {
    if (!text) return '';
    return strong
        ? `<div style="color:${color}; font-size:11px; font-weight:600; line-height:1.5;">${text}</div>`
        : `<div style="color:${color}; font-size:10px; line-height:1.5; margin-bottom:6px;">${text}</div>`;
}

/**
 * A row of actions along the foot. Each carries `data-action`.
 *
 * A button with no color, or the board's accent, is the game's quiet blue button. Any other color is a verdict
 * (good, warn, bad) and keeps its outline.
 *
 * @param {Array<{key: string, label: string, color?: string}>} actions - In display order
 * @returns {string} HTML
 */
export function boardButtonsHTML(actions) {
    return (
        `<div style="display:flex; gap:6px; margin-top:8px;">` +
        (actions || [])
            .map((action) => {
                const verdict = action.color && action.color !== BOARD_COLORS.accent ? action.color : null;
                return verdict
                    ? `<button data-action="${escapeText(action.key)}" style="flex:1; cursor:pointer; padding:4px 0;` +
                          ` border-radius:4px; border:1px solid ${verdict}66; background:transparent; color:${verdict};` +
                          ` font-size:11px;">${escapeText(action.label)}</button>`
                    : `<button data-action="${escapeText(action.key)}" style="flex:1; cursor:pointer; padding:4px 0;` +
                          ` border-radius:4px; border:none; background:${BUTTON_LOOK.quiet.rest};` +
                          ` color:${GAME_COLORS.text}; font-size:11px;">${escapeText(action.label)}</button>`;
            })
            .join('') +
        `</div>`
    );
}

/**
 * The same board as plain text, for the clipboard.
 *
 * @param {string} heading - The first line
 * @param {Array<Object>} rows - From {@link rankRows}
 * @returns {string} One line per player, under the heading
 */
export function boardLines(heading, rows) {
    return [
        heading,
        ...(rows || []).map((row) => {
            // Either figure may be missing; the bracket holds whichever exist
            // rather than opening or closing on its own
            const inside = [
                row.perSecond === null || row.perSecond === undefined
                    ? null
                    : `${formatWithSeparator(Math.round(row.perSecond))}/s`,
                row.share === null || row.share === undefined ? null : `${row.share.toFixed(1)}%`,
            ].filter(Boolean);
            return (
                `${row.rank}. ${row.name} — ${formatWithSeparator(Math.round(row.value || 0))}` +
                (inside.length ? ` (${inside.join(', ')})` : '') +
                (row.detail ? ` · ${row.detail}` : '')
            );
        }),
    ].join('\n');
}

/**
 * One player's per-ability split, ranked — the arithmetic behind the DPS
 * panel's "Click for the per-ability breakdown" rows and the trial
 * scoreboard's expandable rows, so the two draw the same figures from the
 * same rule.
 *
 * `share` is of the **player's own total** rather than the party's: the
 * question a breakdown answers is what this player's damage was made of.
 * Rows are kept even at zero damage — an ability that only ever missed is a
 * fact about the rotation, and dropping it would hide the miss column's
 * reason for existing.
 *
 * @param {Array<{action: string, damage: number}>} abilities - One player's
 *   per-ability tallies, as `damage-tracker.js` and `guild-trial-damage.js`
 *   both shape them
 * @param {Object} [context] - What to divide by
 * @param {number} [context.total] - The player's own damage total
 * @param {number} [context.seconds] - The measurement window
 * @returns {Array<Object>} Ranked rows carrying `rank`, `perSecond`, `share`
 */
export function abilityBreakdownRows(abilities, { total = 0, seconds = 0 } = {}) {
    return [...(abilities || [])]
        .sort((a, b) => (Number(b?.damage) || 0) - (Number(a?.damage) || 0))
        .map((ability, position) => {
            const damage = Number(ability?.damage) || 0;
            return {
                ...ability,
                damage,
                rank: position + 1,
                perSecond: ratePerSecond(damage, seconds),
                share: total > 0 ? (damage / total) * 100 : null,
            };
        });
}

/**
 * An ability row's rate, as the DPS panel prints it: tenths, because at
 * per-ability magnitudes the tenth is a real distinction, or a dash when
 * there is no window to divide by.
 *
 * @param {Object} row - From {@link abilityBreakdownRows}
 * @returns {string}
 */
export function abilityRateText(row) {
    return row?.perSecond === null || row?.perSecond === undefined ? '—' : row.perSecond.toFixed(1);
}

/**
 * An ability row's damage with its share of the player's own total, as the
 * DPS panel prints it: `208.4K (35.5%)`. The share is omitted rather than
 * shown as a made-up 0% when the player's total is nothing to divide by.
 *
 * @param {Object} row - From {@link abilityBreakdownRows}
 * @returns {string}
 */
export function abilityDamageText(row) {
    const figure = formatKMB(Math.round(row?.damage || 0));
    return row?.share === null || row?.share === undefined ? figure : `${figure} (${row.share.toFixed(1)}%)`;
}

/**
 * What an action key is called on screen.
 *
 * `auto` and `idle` are this codebase's own markers, not hrids, so they get
 * words; anything else is looked up in the game data the caller passes and
 * falls back to its slug. The map is a parameter rather than read here so the
 * function stays pure and both panels resolve names through one rule.
 *
 * @param {string} action - `auto`, `idle`, or an ability hrid
 * @param {Object} [detailMap] - The game's `abilityDetailMap`
 * @returns {string} Something readable
 */
export function abilityActionLabel(action, detailMap) {
    if (action === 'auto') return 'Auto attack';
    if (action === 'idle') return 'No ability';
    return detailMap?.[action]?.name || String(action).split('/').pop().replace(/_/g, ' ');
}

/**
 * One breakdown line for a string-built board, indented under its player row.
 *
 * The figures come from {@link abilityDamageText} and {@link abilityRateText}
 * so this line and the DPS panel's grid cells cannot drift apart; what is
 * this function's own is only the compact single-line layout a 320px panel
 * has room for.
 *
 * @param {Object} row - From {@link abilityBreakdownRows}
 * @param {Object} [options] - Drawing options
 * @param {string} [options.label] - The readable name; the raw action otherwise
 * @param {string} [options.color] - Ink for the figures
 * @returns {string} HTML
 */
export function abilityLineHTML(row, { label, color = BOARD_COLORS.dim } = {}) {
    const rate = abilityRateText(row);
    return (
        `<div style="display:flex; gap:6px; align-items:baseline; padding:1px 6px 1px 26px; font-size:10.5px;">` +
        `<span style="color:${color}; min-width:12px;">${row?.rank ?? ''}.</span>` +
        `<span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">` +
        `${escapeText(label || row?.action || '')}</span>` +
        `<span style="margin-left:auto; color:${color}; white-space:nowrap;">${abilityDamageText(row)}` +
        `${rate === '—' ? '' : ` · ${rate}/s`}</span></div>`
    );
}

/**
 * Markup-safe text. A player name is the one field here that comes off the wire.
 * @param {string} value - Anything
 * @returns {string}
 */
export function escapeText(value) {
    return escapeHtml(value ?? '');
}
