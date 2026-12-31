/**
 * The Switch weapon panel (Combat Sim > Configure, beside the weapon slot).
 *
 * Two modes, one Match dropdown for both: "Compare one weapon…" simulates the current kit and the kit built around a
 * picked weapon side by side; "Rank all weapon styles" builds the best kit for every style the player could switch to
 * (one-handed and two-handed apart where a style has both at the tier) and ranks them. Results are kept per player (by hrid), mode, Match and weapon, so another player's tab never shows
 * this one's numbers, and a changed Match is a new result.
 */

import {
    Holdings,
    MATCH_LABELS,
    MATCH_MODES,
    MIN_SWITCH_HOURS,
    buildKitForMatch,
    currentWeapon,
    listSwitchWeapons,
    memoPrice,
    defaultBuyPrice,
    runSwitchSims,
    rowLabel,
    switchRows,
    TIER_MODES,
    ZONE_SORTS,
    bestZone,
    compareMetrics,
    neverWins,
    scoreFigures,
    runZoneSweep,
    sweepRunCeiling,
    tierLabel,
    weaponItemLevels,
    weaponsForStyle,
    workersPerRun,
    buildSlicer,
} from './weapon-switch.js';
import { randomSeed } from './engine/rng.js';
import { MARKETPLACE_LOCATION } from './self-enhance-ladder.js';
import { profitGapMark } from './combat-sim-ui.js';
import { saleTaxRateOf } from './upgrade-advisor.js';
import { maxConcurrentSims } from './sim-performance-settings.js';
import { outputTaxRate } from '../../utils/profit-helpers.js';
import { formatKMB } from '../../utils/formatters.js';
import { ladderScoreRows } from '../../utils/zone-score.js';
import { GAME_COLORS } from '../../utils/game-look.js';

const ACCENT = '#4fc3f7';
const BUTTON =
    'background:rgba(255,255,255,0.06); border:1px solid #444; color:#ccc; padding:2px 8px; border-radius:3px; ' +
    'font-size:11px; cursor:pointer; font-family:inherit;';

/**
 * @param {string} text
 * @returns {string}
 */
function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** @returns {string} An item's name with its level */
function itemName(gameData, hrid, level, always = false) {
    const name =
        gameData?.itemDetailMap?.[hrid]?.name ||
        String(hrid || '')
            .split('/')
            .pop();
    return level || always ? `${name} +${level || 0}` : name;
}

/** @returns {string} An ability's name */
function abilityName(gameData, hrid) {
    return (
        gameData?.abilityDetailMap?.[hrid]?.name ||
        String(hrid || '')
            .split('/')
            .pop()
    );
}

/**
 * How a new ability's level was reached: held as it is, or the books bought on top.
 * @param {Object} to - A `kit.abilities[].to`
 * @returns {string}
 */
export function abilityLevelNote(to) {
    if (to.books == null) return 'books unknown';
    if (to.books > 0) return `+${to.books} book${to.books === 1 ? '' : 's'}`;
    return to.level > (to.heldLevel || 0) ? 'books in the bag' : 'held';
}

/**
 * The switch's net in plain words: "costs X" or "gains X". An unpriced buy or book makes the net a lower bound
 * ("costs at least", or "gains at most" when the known part is a gain); an unpriced sale an upper bound; both, and
 * the net is unknown.
 * @param {Object} cost - From `priceSwitch`
 * @param {boolean} [compact=false] - "≥"/"≤" in place of "at least"/"at most" (ranking cells)
 * @returns {string}
 */
export function netText(cost, compact = false) {
    if (cost.partial === 'both') return 'unknown';
    const gain = cost.net < 0;
    const verb = gain ? 'gains' : 'costs';
    const amount = formatKMB(Math.abs(cost.net));
    if (cost.partial === 'none') return cost.net === 0 ? 'costs nothing' : `${verb} ${amount}`;
    // A lower bound on the net is a floor on the cost but a ceiling on the gain, and the other way round
    const atLeast = (cost.partial === 'atLeast') !== gain;
    const bound = compact ? (atLeast ? '≥' : '≤') : atLeast ? 'at least' : 'at most';
    return `${verb} ${bound} ${amount}`;
}

/**
 * What a switch costs to buy: the pieces bought and the ability books, never the sale of the kit it replaces (shown
 * once, apart: {@link kitSaleHtml}). An unpriced buy or book makes it a floor; nothing priced at all is unknown.
 * @param {Object} cost - From `priceSwitch`
 * @param {boolean} [compact=false] - "≥" in place of "at least" (ranking cells)
 * @returns {string}
 */
export function buyCostText(cost, compact = false) {
    const spend = (cost.buy || 0) + (cost.learn || 0);
    const unpriced = buyUnpricedOf(cost).length > 0;
    if (unpriced && spend === 0) return 'unknown';
    return netText({ ...cost, net: spend, partial: unpriced ? 'atLeast' : 'none' }, compact);
}

/** @returns {string[]} The buys and books a cost could not price */
function buyUnpricedOf(cost) {
    return [...(cost.unpricedBuys || []), ...(cost.unpricedBooks || [])];
}

/**
 * The value of selling the current kit's pieces the switches replace, once above the result: each piece priced once
 * however many switches replace it, "?" naming any unpriced, untradable pieces named as kept.
 * @param {Array<Object>} costs - From `priceSwitch`, one per switch shown
 * @returns {string} HTML, empty when no switch replaces a piece
 */
export function kitSaleHtml(costs) {
    const values = new Map();
    const unpriced = new Set();
    const kept = new Set();
    for (const cost of costs.filter(Boolean)) {
        for (const piece of cost.soldValues || []) values.set(piece.name, piece.value);
        for (const name of cost.unpricedSells || []) unpriced.add(name);
        for (const name of cost.kept || []) kept.add(name);
    }
    if (!values.size && !unpriced.size && !kept.size) return '';
    let html = '';
    if (values.size || unpriced.size) {
        const total = [...values.values()].reduce((sum, value) => sum + value, 0);
        const known = values.size ? `~${formatKMB(total)} (${[...values.keys()].join(', ')})` : '';
        const unknown = unpriced.size ? `? (${[...unpriced].join(', ')} unpriced)` : '';
        html += `Selling your current kit: ${esc([known, unknown].filter(Boolean).join(' + '))}, after tax; not counted in any switch cost.`;
    }
    if (kept.size)
        html += `<div style="color:${GAME_COLORS.textDim};">Cannot be sold, kept: ${esc([...kept].join(', '))}</div>`;
    return `<div data-switch-kit-sale style="font-size:11px; margin-bottom:4px;">${html}</div>`;
}

/** One side of the cost line: the priced sum, then "?" naming what is unpriced */
function costPart(value, unpriced, covered = []) {
    const known = covered.length ? `${formatKMB(value)} (${covered.join(', ')})` : formatKMB(value);
    if (!unpriced.length) return known;
    const unknown = `? (${unpriced.join(', ')} unpriced)`;
    return value === 0 && !covered.length ? unknown : `${known} + ${unknown}`;
}

/**
 * The switch cost line: "buy X, level abilities Y: costs N", with "?" naming each unpriced piece. What must be
 * bought only; the current kit's sale is shown once apart ({@link kitSaleHtml}).
 * @param {Object} cost - From `priceSwitch`
 * @returns {string} HTML
 */
export function costLineHtml(cost) {
    if (!cost) return '';
    return (
        `Switch cost: buy ${esc(costPart(cost.buy, cost.unpricedBuys))}, ` +
        `level abilities ${esc(costPart(cost.learn, cost.unpricedBooks || []))}: <b>${esc(buyCostText(cost))}</b>`
    );
}

/** @returns {string[]} Every buy and book a cost could not price (the sale is shown apart) */
function unpricedOf(cost) {
    return buyUnpricedOf(cost);
}

/**
 * @param {Object|null} cost
 * @returns {string} HTML naming what a ranking row's cost could not price, empty when it priced everything
 */
function unpricedNote(cost) {
    const unpriced = cost ? unpricedOf(cost) : [];
    if (!unpriced.length) return '';
    return `<div style="font-size:10px; color:#ff9800;">Unpriced: ${esc(unpriced.join(', '))}</div>`;
}

/**
 * The cost cell of a ranking row: what must be bought, in words with its bound, and which piece is unpriced on hover.
 * @param {Object} cost
 * @returns {string} HTML
 */
function costCellHtml(cost) {
    if (!cost) return '—';
    const unpriced = unpricedOf(cost);
    const title = unpriced.length ? ` title="Unpriced: ${esc(unpriced.join(', '))}"` : '';
    return `<span data-switch-cost-cell${title}>${esc(buyCostText(cost, true))}${unpriced.length ? ' <span style="color:#ff9800;">*</span>' : ''}</span>`;
}

/**
 * @param {Object} budget - From `buildKitForMatch`
 * @param {Object} [gameData] - For the abilities' names
 * @returns {string} The budget the "Same total cost" kit was built for, and the levels it bought the new abilities
 */
export function budgetLine(budget, gameData) {
    if (!budget) return '';
    const value = `${budget.partial ? '≥ ' : ''}${formatKMB(budget.value)}`;
    const head = `Budget ${value} (the replaced pieces sold after tax)`;
    const levels = (budget.abilities || [])
        .map((a) => `${abilityName(gameData, a.hrid)} Lv ${a.level} (${abilityLevelNote(a)})`)
        .join(', ');
    const tail = levels ? ` Abilities, the rest split evenly: ${levels}.` : '';
    if (budget.overBudget) return `${head}: nothing fits, the cheapest kit at +0 is shown.${tail}`;
    return `${head}: pieces matched at +${budget.level}.${tail}`;
}

/**
 * The rows of the bag a run reads, in a stable order: equipment and ability books only (what `Holdings` keeps), not
 * the marketplace's. Not part of a result's key: a book dropping while the character fights would throw away a run of
 * minutes. A result remembers it instead, and says when it has changed since ({@link heldState}).
 * @param {Array<Object>|null} items
 * @param {Object} [details] - `itemDetailMap`
 * @returns {Array|null}
 */
function heldSignature(items, details) {
    if (!Array.isArray(items)) return items ?? null;
    return items
        .filter(
            (row) =>
                row?.itemHrid &&
                row.itemLocationHrid !== MARKETPLACE_LOCATION &&
                (!details || details[row.itemHrid]?.equipmentDetail || details[row.itemHrid]?.abilityBookDetail)
        )
        .map((row) => [row.itemHrid, row.enhancementLevel || 0, row.count ?? 1])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
}

/**
 * A short signature of what a run was built from: the party's builds, zone, tier, hours, community buffs and the
 * pricing basis (mode and patient ticks). What the character holds is {@link heldState}'s.
 * @param {Object|null} ctx
 * @returns {string}
 */
export function inputSignature(ctx) {
    if (!ctx || ctx.error) return '';
    const text = JSON.stringify([
        ctx.playerDTOs,
        ctx.zoneHrid,
        ctx.difficultyTier,
        ctx.hours,
        ctx.communityBuffs,
        ctx.priceBasis,
        ctx.sweepZones,
        ctx.sweepHours,
    ]);
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
    return `${text.length}:${hash >>> 0}`;
}

/**
 * What the switch costs and the picks read of the character's own: gear held, books and ability levels.
 * @param {Object|null} ctx
 * @returns {string}
 */
export function heldState(ctx) {
    return JSON.stringify([
        heldSignature(ctx?.items, ctx?.gameData?.itemDetailMap),
        (ctx?.abilities || []).map((entry) => [entry?.abilityHrid, entry?.level]),
    ]);
}

/** The figures a row shows, from `computeMetrics` */
const METRICS = [
    { key: 'dps', label: 'DPS', read: (m) => m.dps, fmt: (v) => formatKMB(v, 1) },
    { key: 'xp', label: 'XP/hr', read: (m) => m.xpPerHour, fmt: (v) => formatKMB(v, 1) },
    { key: 'profit', label: 'Profit/day', read: (m) => m.profitPerHour * 24, fmt: (v) => formatKMB(v, 1) },
    { key: 'deaths', label: 'Deaths/hr', read: (m) => m.deathsPerHour, fmt: (v) => v.toFixed(2) },
];

/** The All Zones Score of a kit's best zone, shown when the zones are ranked by it */
const SCORE_METRIC = { key: 'score', label: 'Score', read: (m) => m.score, fmt: (v) => String(Math.round(v)) };

/**
 * @param {Object} result - A `sweepView`, or a configured-zone result
 * @returns {Array<Object>} The figures it shows
 */
function metricsFor(result) {
    return result.best && result.sort === 'score' ? [SCORE_METRIC, ...METRICS] : METRICS;
}

/**
 * One figure, marked when it rests on something unpriced: a drop counted as 0 makes the profit at least what is
 * shown (≥), a running cost counted as free at most (≤), both neither (?).
 * @param {Object} metric - From METRICS
 * @param {Object} m - Metrics from `computeMetrics`
 * @returns {string} HTML
 */
export function metricValueHtml(metric, m) {
    const text = metric.fmt(metric.read(m));
    // The Score is placed from the profit, so a profit that is only a bound makes it one too
    if (metric.key !== 'profit' && metric.key !== 'score') return text;
    // Same rule as the results table: a drop left out is a floor, a cost left out a ceiling, both neither
    const costs = m.unpricedCost || [];
    const drops = [...(m.unpriced || []).filter((hrid) => !costs.includes(hrid)), ...(m.partialDrops || [])];
    const mark = profitGapMark({ unpricedDrops: drops, unpricedCosts: costs });
    return mark ? `${mark}${text}` : text;
}

/**
 * A change against the current kit, colored: better green, worse red (fewer deaths is better).
 * @returns {string} HTML
 */
function deltaHtml(metric, base, value) {
    if (!Number.isFinite(base) || !Number.isFinite(value)) return '';
    const diff = value - base;
    if (Math.abs(diff) < 1e-9) return '';
    const better = metric.key === 'deaths' ? diff < 0 : diff > 0;
    const pct = base !== 0 ? ` (${diff > 0 ? '+' : ''}${((diff / Math.abs(base)) * 100).toFixed(1)}%)` : '';
    return ` <span style="color:${better ? GAME_COLORS.good : GAME_COLORS.bad};">${diff > 0 ? '+' : ''}${metric.fmt(diff)}${pct}</span>`;
}

/**
 * The kit lines for one side of the comparison.
 * @param {Object} gameData
 * @param {Object} dto - The build
 * @param {Object|null} kit - The switched kit (null for the current side)
 * @returns {Object} Cell HTML by row
 */
function kitCells(gameData, dto, kit) {
    const weapon = currentWeapon(dto, gameData);
    const off = dto.equipment?.['/equipment_types/off_hand'];
    const swapped = new Map((kit?.abilities || []).filter((swap) => swap.to).map((swap) => [swap.slot, swap.to]));
    const abilities = (dto.abilities || [])
        .map((a, slot) => {
            if (!a?.hrid) return null;
            const to = swapped.get(slot);
            const note = to?.hrid === a.hrid ? ` (${abilityLevelNote(to)})` : '';
            return `${abilityName(gameData, a.hrid)} Lv ${a.level}${note}`;
        })
        .filter(Boolean)
        .join(', ');
    const drinks = (dto.drinks || [])
        .filter((d) => d?.hrid)
        .map((d) => itemName(gameData, d.hrid))
        .join(', ');
    let gear = '';
    if (kit) {
        gear = kit.gear
            .map((g) =>
                g.to
                    ? `${itemName(gameData, g.from.hrid, g.from.level)} → ${itemName(gameData, g.to.hrid, g.to.level, true)}${g.to.held ? ' (held)' : ''}`
                    : `${itemName(gameData, g.from.hrid, g.from.level)} kept`
            )
            .join('<br>');
    }
    let offText = off?.hrid ? esc(itemName(gameData, off.hrid, off.enhancementLevel, true)) : '—';
    if (kit?.offHand?.action === 'dropped') offText = `— (${esc(itemName(gameData, kit.offHand.hrid))} dropped)`;
    if (kit?.offHand?.action === 'none' && kit.weapon.slot === '/equipment_types/two_hand')
        offText = '— (none to drop)';
    // A weapon and off hand always show their level, +0 included, whichever Match built them
    const weaponText = weapon ? esc(itemName(gameData, weapon.hrid, weapon.enhancementLevel, true)) : 'None';
    return {
        weapon: kit ? `${weaponText}${kit.weapon.held ? ' (held)' : ' (bought)'}` : weaponText,
        off: offText,
        abilities: esc(abilities) || '—',
        drinks: esc(drinks) || '—',
        gear: kit ? gear || '—' : '',
    };
}

/** Labels of the all-zones sorts */
const SORT_LABELS = { score: 'Score', profit: 'Profit', xp: 'XP', dps: 'DPS' };

/**
 * An all-zones result read under one sort: each kit's best zone tier and its figures. A configured-zone result is
 * returned as it is. The sort is a view only: changing it re-reads the same runs.
 * @param {Object} result
 * @param {string} sort - A key of `ZONE_SORTS`
 * @param {Function} [scoreRows] - The All Zones table's scorer, on the scale picked there
 * @returns {Object} The result with `metrics` and `best` by kit key
 */
export function sweepView(result, sort, scoreRows = ladderScoreRows) {
    if (!result?.sweep) return result;
    const metrics = new Map();
    const best = new Map();
    const scored = scoreFigures(new Map([...result.sweep].map(([key, entry]) => [key, entry.figures])), scoreRows);
    for (const [key, entry] of result.sweep) {
        const pick = bestZone(scored.get(key), sort);
        if (!pick) continue;
        metrics.set(key, pick.metrics);
        best.set(key, {
            ...pick,
            complete: entry.complete,
            zonesRun: new Set(entry.figures.map((f) => f.zoneHrid)).size,
        });
    }
    return { ...result, metrics, best, sort };
}

/**
 * @param {Object} pick - A `sweepView` best entry
 * @param {Object} result
 * @returns {string} "Best zone: Zone T2", with whether it is final
 */
export function bestZoneText(pick, result) {
    const name = result.zoneNames?.[pick.zoneHrid] || String(pick.zoneHrid).split('/').pop();
    let text = `Best zone: ${name} T${pick.tier}`;
    if (!pick.complete) text += ` (stopped: best of ${pick.zonesRun} of ${result.zonesTotal} zones)`;
    return text;
}

/**
 * The Compare result: current kit and switched kit side by side, their figures, and the switch cost.
 * @param {Object} result
 * @returns {string} HTML
 */
export function compareResultHtml(result) {
    const { gameData, currentDto, kit, cost, budget, metrics, match, hours, stopped } = result;
    const now = kitCells(gameData, currentDto, null);
    const next = kitCells(gameData, kit.dto, kit);
    const td = 'padding:2px 6px; vertical-align:top; border-top:1px solid #2a2a2a;';
    const row = (label, a, b) =>
        `<tr><td style="${td} color:${GAME_COLORS.textDim};">${label}</td><td style="${td}">${a}</td><td style="${td}">${b}</td></tr>`;
    let html = kitSaleHtml([cost]);
    html += `<table data-switch-compare style="width:100%; border-collapse:collapse; font-size:11px;">`;
    html += `<tr><th></th><th style="text-align:left; padding:2px 6px;">Current kit</th><th style="text-align:left; padding:2px 6px;">Switched kit</th></tr>`;
    html += row('Weapon', now.weapon, next.weapon);
    html += row('Off hand', now.off, next.off);
    html += row('Abilities', now.abilities, next.abilities);
    html += row('Drinks', now.drinks, next.drinks);
    html += row('Changed gear', '', next.gear);
    if (result.best) {
        const zoneCell = (key) => (result.best.get(key) ? esc(bestZoneText(result.best.get(key), result)) : '—');
        html += row(`Best zone (${SORT_LABELS[result.sort] || 'Score'})`, zoneCell('current'), zoneCell('switched'));
    }
    const base = metrics?.get('current');
    const switched = metrics?.get('switched');
    for (const metric of metricsFor(result)) {
        const a = base ? metric.read(base) : null;
        const b = switched ? metric.read(switched) : null;
        html += row(
            metric.label,
            a == null ? '—' : metricValueHtml(metric, base),
            b == null ? (stopped ? 'stopped' : '—') : `${metricValueHtml(metric, switched)}${deltaHtml(metric, a, b)}`
        );
    }
    if (neverWins(base) || neverWins(switched)) {
        const note = (m) =>
            neverWins(m)
                ? `<span data-switch-never-wins style="color:${GAME_COLORS.bad};">Never wins a fight</span>`
                : '';
        html += row('Fights', note(base), note(switched));
    }
    html += '</table>';
    html += `<div data-switch-cost style="margin-top:6px; font-size:11px;">${costLineHtml(cost)}</div>`;
    if (budget)
        html += `<div style="font-size:11px; color:${GAME_COLORS.textDim};">${esc(budgetLine(budget, gameData))}</div>`;
    html += notesHtml(gameData, kit);
    html += `<div style="font-size:10px; color:${GAME_COLORS.textDim}; margin-top:4px;">Match: ${esc(MATCH_LABELS[match])} · ${
        result.sweep
            ? `all zones: each kit climbs every zone while it clears it, ${hours} h a run, one seed per zone tier; the two kits' best zones can differ.`
            : `${hours} h each on one seed, so the difference is the switch.`
    }</div>`;
    return html;
}

/** Notes and trigger resets under a result */
function notesHtml(gameData, kit) {
    const lines = [...(kit.notes || [])];
    for (const learn of kit.learns || []) {
        const name = abilityName(gameData, learn.hrid);
        const from = learn.fromLevel > 0 ? `is held at Lv ${learn.fromLevel}` : 'is not held';
        const books =
            learn.books == null
                ? 'game data does not say how many books that takes'
                : `${learn.books} book${learn.books === 1 ? '' : 's'} in the cost` +
                  (learn.heldBooks > 0 ? ' after those in the bag' : '');
        lines.push(`${name} ${from}: simulated at Lv ${learn.level}, ${books}.`);
    }
    for (const reset of kit.triggerResets || []) {
        const name = reset.kind === 'ability' ? abilityName(gameData, reset.hrid) : itemName(gameData, reset.hrid);
        lines.push(`${name}: its trigger watched something that left the kit, set back to the default.`);
    }
    for (const swap of kit.abilities || []) {
        if (swap.to && swap.triggers === 'default') {
            lines.push(`${abilityName(gameData, swap.to.hrid)} starts on its default triggers.`);
        }
    }
    if (!lines.length) return '';
    return `<ul style="margin:4px 0 0 16px; padding:0; font-size:10px; color:${GAME_COLORS.textDim};">${lines
        .map((line) => `<li>${esc(line)}</li>`)
        .join('')}</ul>`;
}

/**
 * @param {Object} m - A kit's metrics
 * @returns {string} HTML: a plain line when the kit never wins a fight in the run, else ''
 */
function neverWinsNote(m) {
    if (!neverWins(m)) return '';
    return `<div data-switch-never-wins style="font-size:10px; color:${GAME_COLORS.bad};">Never wins a fight in this run (ranked last)</div>`;
}

/**
 * The ranking: one row per style (or per hand of a style, {@link switchRows}), best DPS first, greyed rows for a style no weapon of which can be worn.
 * @param {Object} result
 * @returns {string} HTML
 */
export function rankResultHtml(result) {
    const { gameData, rows, metrics, match, hours, stopped, done, total } = result;
    const measured = rows.filter((r) => r.kit && metrics.get(r.key));
    const unrun = rows.filter((r) => r.kit && !metrics.get(r.key));
    const greyed = rows.filter((r) => !r.kit);
    // All zones: by the sort picked for the best zone; one zone: by DPS
    const field = result.best ? ZONE_SORTS[result.sort] || ZONE_SORTS.score : 'dps';
    // A kit that never wins a fight has zero XP and profit, which would outrank a winning kit that runs at a loss
    measured.sort(
        (a, b) =>
            Number(neverWins(metrics.get(a.key))) - Number(neverWins(metrics.get(b.key))) ||
            compareMetrics(metrics.get(a.key), metrics.get(b.key), field)
    );
    const columns = metricsFor(result);
    const td = 'padding:2px 6px; border-top:1px solid #2a2a2a; vertical-align:top;';
    let html = kitSaleHtml(rows.filter((r) => !r.current).map((r) => r.cost));
    html += `<table data-switch-rank style="width:100%; border-collapse:collapse; font-size:11px;">`;
    html += `<tr>${[
        '#',
        'Weapon (style)',
        ...columns.map((c) => (c.key === 'deaths' ? 'Deaths' : c.label)),
        'Switch cost',
    ]
        .map((h) => `<th style="text-align:left; padding:2px 6px;">${h}</th>`)
        .join('')}</tr>`;
    measured.forEach((r, index) => {
        const m = metrics.get(r.key);
        const name = `${esc(r.weaponName)} (${esc(r.styleLabel)})${r.current ? ' <i>current</i>' : ''}`;
        html += `<tr data-switch-rank-row="${esc(r.key)}"><td style="${td}">${index + 1}</td><td style="${td}">${name}${
            r.budget
                ? `<div style="font-size:10px; color:${GAME_COLORS.textDim};">${esc(budgetLine(r.budget, gameData))}</div>`
                : ''
        }${unpricedNote(r.cost)}${neverWinsNote(m)}${
            result.best?.get(r.key)
                ? `<div data-switch-best-zone style="font-size:10px;">${esc(bestZoneText(result.best.get(r.key), result))}</div>`
                : ''
        }<div style="font-size:10px; color:${GAME_COLORS.textDim};">Match: ${esc(MATCH_LABELS[match])}${
            r.current ? '' : ` · Tier: ${esc(tierLabel(result.tier ?? 'best'))}`
        }</div></td>${columns
            .map((metric) => `<td style="${td}">${metricValueHtml(metric, m)}</td>`)
            .join('')}<td style="${td}">${r.current ? '—' : costCellHtml(r.cost)}</td></tr>`;
    });
    for (const r of unrun) {
        html += `<tr data-switch-rank-row="${esc(r.key)}" style="opacity:0.6;"><td style="${td}">–</td><td style="${td}">${esc(
            r.weaponName
        )} (${esc(r.styleLabel)})${unpricedNote(r.cost)}</td><td style="${td}" colspan="${columns.length}">${stopped ? 'Not run (stopped)' : 'Waiting'}</td><td style="${td}">${
            r.current ? '—' : costCellHtml(r.cost)
        }</td></tr>`;
    }
    for (const r of greyed) {
        html += `<tr data-switch-rank-row="${esc(r.key)}" data-unwearable style="opacity:0.45;"><td style="${td}">–</td><td style="${td}">${esc(
            r.styleLabel
        )}</td><td style="${td}" colspan="${columns.length + 1}">${esc(r.reason)}</td></tr>`;
    }
    html += '</table>';
    if (!measured.length && !unrun.length && greyed.length) {
        html += `<div style="font-size:11px; color:#ff9800;">No style can be simulated: every other weapon needs higher levels.</div>`;
    }
    if (stopped) html += `<div style="font-size:11px; color:#ff9800;">Stopped after ${done} of ${total} kits.</div>`;
    html += `<div style="font-size:10px; color:${GAME_COLORS.textDim}; margin-top:4px;">Match: ${esc(MATCH_LABELS[match])} · ${
        result.sweep ? `all zones, ${hours} h a run, one seed per zone tier` : `${hours} h each on one seed`
    } · ${gameData ? 'cost is the switch from the current kit' : ''}</div>`;
    return html;
}

/**
 * The panel itself. Mounted by the Combat Sim beside its editor; `detach()` stops any run and removes everything.
 */
export class WeaponSwitchPanel {
    /**
     * @param {Object} options
     * @param {HTMLElement} options.mount - Element the panel is inserted into
     * @param {HTMLElement} [options.before] - The child it goes in front of (appended after the last child when omitted)
     * @param {Function} options.getContext - (playerHrid) → the run's context, or `{error}`:
     *   `{gameData, playerDTOs, playerName, isSelf, items, abilities, zoneHrid, difficultyTier, hours, communityBuffs,
     *   ownerId, stillOwner: (id) => boolean}`
     */
    constructor({ mount, before = null, getContext }) {
        this._mount = mount;
        this._before = before;
        this._getContext = getContext;
        this._el = null;
        this._hrid = null;
        this._mode = 'compare';
        /** One seed per player (`_seedFor`) */
        this._seeds = new Map();
        this._match = 'equivalent';
        /** Rank's weapon tier: `best`, `worn` or an item level */
        this._tier = 'best';
        /** `configured` (the Configure zone and tier) or `all` (every zone each kit clears) */
        this._zones = 'configured';
        /** How an all-zones result picks each kit's best zone; a view, not part of the key */
        this._sort = 'score';
        this._picked = '';
        /** @type {Map<string, Object>} Results by player hrid, mode, Match and weapon */
        this._results = new Map();
        this._run = null;
        /** Kits are being built (before any simulation starts); Stop asks the build to end */
        this._building = false;
        this._buildToken = null;
        this._buildStopped = false;
        this._status = '';
    }

    /**
     * The key a result is kept under: everything that changes it (the player, mode, Match, weapon, and the builds,
     * zone, tier and hours it was simulated with).
     * @param {Object|null} ctx - From `getContext`
     * @param {string} [mode]
     * @returns {string}
     */
    _key(ctx, mode = this._mode) {
        return [
            this._hrid,
            mode,
            this._match,
            // Compare does not use Tier
            mode === 'rank' ? this._tier : '',
            this._zones,
            mode === 'compare' ? this._picked : '',
            inputSignature(ctx),
        ].join('|');
    }

    /**
     * Open (or retarget) the panel for one player.
     * @param {string} playerHrid
     */
    open(playerHrid) {
        if (!this._el) {
            this._el = document.createElement('div');
            this._el.setAttribute('data-weapon-switch-panel', '');
            // Its own section with a height cap: the equipment above keeps its room and this scrolls
            this._el.style.cssText = `border:1px solid ${GAME_COLORS.border}; border-radius:4px; padding:6px 8px; margin:6px 14px; font-size:12px; color:#e0e0e0; flex-shrink:0; max-height:45vh; overflow-y:auto;`;
            this._el.addEventListener('click', (event) => this._onClick(event));
            this._el.addEventListener('change', (event) => this._onChange(event));
            if (this._before) this._mount.insertBefore(this._el, this._before);
            else this._mount.appendChild(this._el);
        }
        if (this._hrid !== playerHrid) {
            this._picked = '';
            // A build for the player this panel showed is abandoned (its run checks who the panel shows)
            this._building = false;
            this._buildToken = null;
        }
        this._hrid = playerHrid;
        this._status = '';
        this.render();
    }

    /** Whether the panel is showing */
    isOpen() {
        return Boolean(this._el);
    }

    /** Stop any run and remove the panel and its listeners */
    detach() {
        this._run?.controller.abort();
        this._run = null;
        this._buildStopped = true;
        this._el?.remove();
        this._el = null;
        this._results.clear();
        this._hrid = null;
    }

    /** Drop the results measured for a player (their build changed or they left) */
    forget(playerHrid) {
        this._seeds.delete(playerHrid);
        for (const key of [...this._results.keys()]) if (key.startsWith(`${playerHrid}|`)) this._results.delete(key);
    }

    /**
     * One seed per player, kept until their inputs change (`forget`): every Match mode, Tier, zone choice and press
     * then fights the same luck, so two results differ by the kit.
     * @param {string} playerHrid
     * @returns {number}
     */
    _seedFor(playerHrid) {
        if (!this._seeds.has(playerHrid)) this._seeds.set(playerHrid, randomSeed());
        return this._seeds.get(playerHrid);
    }

    render() {
        if (!this._el) return;
        const ctx = this._getContext(this._hrid);
        let html = `<div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">`;
        html += `<b style="color:${ACCENT};">Switch weapon</b>`;
        html += `<span style="color:${GAME_COLORS.textDim};">${esc(ctx?.playerName || '')}</span>`;
        html += `<button data-switch-close aria-label="Close Switch weapon" style="${BUTTON} margin-left:auto;">×</button></div>`;
        const zoneNote = this._zones === 'all' ? ctx?.sweepZoneNote : ctx?.zoneNote;
        if (zoneNote) html += `<div data-zone-note style="color:#ffb74d; font-size:11px;">${esc(zoneNote)}</div>`;
        if (ctx?.error) {
            this._el.innerHTML = `${html}<div style="color:#ff9800;">${esc(ctx.error)}</div>`;
            return;
        }
        const running = Boolean(this._run || this._building);
        const tab = (mode, label) =>
            `<button data-switch-mode="${mode}" ${running ? 'disabled' : ''} style="${BUTTON} ${
                this._mode === mode ? `border-color:${ACCENT}; color:${ACCENT};` : ''
            }">${label}</button>`;
        html += `<div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:6px;">`;
        html += tab('compare', 'Compare one weapon…') + tab('rank', 'Rank all weapon styles');
        html += `<label style="margin-left:auto; color:${GAME_COLORS.textDim};">Match <select data-switch-match ${
            running ? 'disabled' : ''
        } style="background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; font-size:11px;">${MATCH_MODES.map(
            (m) => `<option value="${m}" ${m === this._match ? 'selected' : ''}>${MATCH_LABELS[m]}</option>`
        ).join('')}</select></label>`;
        // Tier picks each style's weapon for Rank; Compare uses the weapon picked, its gear following that weapon
        const tiers = [...TIER_MODES, ...weaponItemLevels(ctx.gameData)];
        if (this._mode === 'rank')
            html += `<label style="color:${GAME_COLORS.textDim};">Tier <select data-switch-tier ${
                running ? 'disabled' : ''
            } style="background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; font-size:11px;">${tiers
                .map(
                    (t) =>
                        `<option value="${esc(String(t))}" ${String(t) === String(this._tier) ? 'selected' : ''}>${esc(tierLabel(t))}</option>`
                )
                .join('')}</select></label>`;
        html += '</div>';
        html += this._zoneControls(ctx, running);
        if (this._mode === 'compare') {
            html += `<div style="font-size:10px; color:${GAME_COLORS.textDim}; margin-bottom:4px;">The off hand and style gear follow the picked weapon's tier.</div>`;
        }

        const dto = ctx.playerDTOs.find((p) => p?.hrid === this._hrid);
        if (this._mode === 'compare') html += this._compareControls(ctx, dto, running);
        else html += this._rankControls(ctx, dto, running);

        html += `<div style="font-size:10px; color:${GAME_COLORS.textDim}; margin-top:4px;">Each kit runs ${Math.max(
            MIN_SWITCH_HOURS,
            (this._zones === 'all' ? ctx.sweepHours : ctx.hours) || 0
        )} simulated hours (never fewer than ${MIN_SWITCH_HOURS}).</div>`;
        if (this._status)
            html += `<div data-switch-status style="margin-top:4px; font-size:11px;">${esc(this._status)}</div>`;
        const result = this._results.get(this._key(ctx));
        if (result) {
            // A result that cannot be drawn says so; the controls above it still work
            let body;
            try {
                const view = sweepView(result, this._sort, ctx.scoreZones);
                body = view.mode === 'compare' ? compareResultHtml(view) : rankResultHtml(view);
            } catch (error) {
                console.error('[WeaponSwitch] Result could not be drawn:', error);
                body = `<div data-switch-draw-error style="color:#ff9800;">Result could not be drawn: ${esc(
                    error?.message || String(error)
                )}</div>`;
            }
            // Collapsible, so the controls and the equipment can be had back without losing the result
            const open = this._resultsOpen !== false;
            html += `<div style="margin-top:4px;"><button data-switch-results-toggle aria-expanded="${open}" style="${BUTTON}">${
                open ? 'Hide result ▴' : 'Show result ▾'
            }</button></div>`;
            if (open && result.held !== heldState(ctx)) {
                html += `<div data-switch-held-changed style="margin-top:4px; font-size:11px; color:${GAME_COLORS.textDim};">Your spare gear, books or ability levels changed since this run: the switch costs are from before that.</div>`;
            }
            if (open) html += `<div data-switch-result style="margin-top:6px;">${body}</div>`;
        }
        this._el.innerHTML = html;
        this._fit(Boolean(result && this._resultsOpen !== false));
    }

    /**
     * Height: capped below the equipment, or, while a result is shown, two thirds of the window beside the equipment's
     * third, so the table has the room and the panel stays its only scroller.
     * @param {boolean} showing
     */
    _fit(showing) {
        const style = this._el.style;
        style.flex = showing ? '2 1 0' : '0 0 auto';
        style.minHeight = showing ? '0' : '';
        style.maxHeight = showing ? 'none' : '45vh';
    }

    /**
     * The zone choice: the configured zone, or every zone with the best for each kit (and the sort that picks it), with
     * how many runs that can take.
     */
    _zoneControls(ctx, running) {
        const select = (attr, options, value) =>
            `<select ${attr} ${running ? 'disabled' : ''} style="background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; font-size:11px;">${options
                .map(([v, label]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${esc(label)}</option>`)
                .join('')}</select>`;
        let html = `<div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:4px; color:${GAME_COLORS.textDim};">`;
        html += `<label>Zones ${select(
            'data-switch-zones',
            [
                ['configured', 'Configured zone'],
                ['all', 'All zones — best for each kit'],
            ],
            this._zones
        )}</label>`;
        if (this._zones === 'all') {
            html += `<label>Best by ${select(
                'data-switch-sort',
                Object.keys(ZONE_SORTS).map((k) => [k, SORT_LABELS[k]]),
                this._sort
            )}</label>`;
        }
        html += '</div>';
        if (this._zones === 'all') {
            const zones = ctx.sweepZones || [];
            const tiers = sweepRunCeiling(zones, 1);
            const kits = this._mode === 'compare' ? 2 : this._rankKitCount(ctx);
            const hours = Math.max(MIN_SWITCH_HOURS, ctx.sweepHours || 0);
            const detail = `${zones.length} zones (${tiers} zone tiers) × ${kits} kits: up to ${tiers * kits} runs of ${hours} h, ${
                ctx.sweepZonesSource !== 'all'
                    ? 'the zones ticked in All Zones'
                    : ctx.sweepZonesIgnored > 0
                      ? 'every zone (the boxes ticked in All Zones are dungeons or single monsters, which this leaves out)'
                      : 'every zone (none ticked in All Zones)'
            }. A zone's next tier runs unless both XP and profit fell from the tier below. Deaths do not end the climb, since the time they cost is in both figures; single monsters and dungeons are left out.`;
            html += `<div data-switch-sweep-size title="${esc(detail)}" style="font-size:10px; color:${GAME_COLORS.textDim}; margin-bottom:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${zones.length} ${
                ctx.sweepZonesSource === 'all' ? '' : 'ticked '
            }zones${ctx.sweepZonesSource === 'all' && ctx.sweepZonesIgnored > 0 ? ' (ticked ones left out)' : ''} × ${kits} kits: up to ${tiers * kits} runs of ${hours} h ⓘ</div>`;
        }
        return html;
    }

    /** @returns {number} Kits a ranking runs: each row with a wearable weapon, and the current kit */
    _rankKitCount(ctx) {
        const dto = ctx.playerDTOs.find((p) => p?.hrid === this._hrid);
        return switchRows(dto, ctx.gameData, this._tier).filter((row) => row.runnable).length + 1;
    }

    _compareControls(ctx, dto, running) {
        const weapons = listSwitchWeapons(dto, ctx.gameData).filter((w) => !w.isCurrent);
        if (!weapons.length) {
            return `<div data-switch-empty style="color:#ff9800;">No other weapon in the game data to switch to.</div>`;
        }
        const groups = new Map();
        for (const w of weapons) {
            if (!groups.has(w.styleLabel)) groups.set(w.styleLabel, []);
            groups.get(w.styleLabel).push(w);
        }
        let options = `<option value="">Pick a weapon…</option>`;
        for (const [label, list] of groups) {
            options += `<optgroup label="${esc(label)}">${list
                .map(
                    (w) =>
                        `<option value="${esc(w.hrid)}" ${w.wearable ? '' : 'disabled'} ${
                            w.hrid === this._picked ? 'selected' : ''
                        }>${esc(w.name)}${w.wearable ? '' : ` (needs ${esc(w.unmet.join(', '))})`}</option>`
                )
                .join('')}</optgroup>`;
        }
        let html = `<div style="display:flex; gap:6px; align-items:center;">`;
        html += `<select data-switch-weapon ${running ? 'disabled' : ''} style="flex:1; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; font-size:11px;">${options}</select>`;
        html += running
            ? `<button data-switch-stop style="${BUTTON}">Stop</button>`
            : `<button data-switch-run="compare" ${this._picked ? '' : 'disabled'} style="${BUTTON}">Compare</button>`;
        html += '</div>';
        if (!weapons.some((w) => w.wearable)) {
            html += `<div data-switch-none-wearable style="color:#ff9800; font-size:11px;">None of these weapons can be worn at this character's levels.</div>`;
        }
        return html;
    }

    _rankControls(ctx, dto, running) {
        const rows = switchRows(dto, ctx.gameData, this._tier);
        if (!rows.length) {
            return `<div data-switch-empty style="color:#ff9800;">No other weapon style to switch to.</div>`;
        }
        // The count on the button is what runs under this Tier, and the current kit
        const runnable = rows.filter((row) => row.runnable).length;
        const greyed = rows.length - runnable;
        const note = greyed
            ? ` <span style="color:${GAME_COLORS.textDim};">(${greyed} style${greyed === 1 ? '' : 's'} not offered at this tier or not wearable, listed only)</span>`
            : '';
        return running
            ? `<button data-switch-stop style="${BUTTON}">Stop</button>`
            : `<button data-switch-run="rank" title="${esc(
                  `One kit for each of the ${runnable} style${runnable === 1 ? '' : 's'} with a weapon at this Tier (one-handed and two-handed counted apart), plus your current kit`
              )}" style="${BUTTON}">Rank ${runnable + 1} kit${runnable === 0 ? '' : 's'}</button>${note}`;
    }

    _onChange(event) {
        const target = event.target;
        if (target.matches?.('[data-switch-match]')) {
            this._match = target.value;
            this._status = '';
            this.render();
        } else if (target.matches?.('[data-switch-zones]')) {
            this._zones = target.value === 'all' ? 'all' : 'configured';
            this._status = '';
            this.render();
        } else if (target.matches?.('[data-switch-sort]')) {
            this._sort = ZONE_SORTS[target.value] ? target.value : 'score';
            this.render();
        } else if (target.matches?.('[data-switch-tier]')) {
            this._tier = /^\d+$/.test(target.value) ? Number(target.value) : target.value;
            this._status = '';
            this.render();
        } else if (target.matches?.('[data-switch-weapon]')) {
            this._picked = target.value;
            this._status = '';
            this.render();
        }
    }

    _onClick(event) {
        const button = event.target.closest?.('button');
        if (!button || button.disabled) return;
        if (button.hasAttribute('data-switch-close')) {
            this.detach();
        } else if (button.dataset.switchMode) {
            this._mode = button.dataset.switchMode;
            this._status = '';
            this.render();
        } else if (button.hasAttribute('data-switch-results-toggle')) {
            this._resultsOpen = this._resultsOpen === false;
            this.render();
        } else if (button.hasAttribute('data-switch-stop')) {
            this._run?.controller.abort();
            if (this._building) this._buildStopped = true;
        } else if (button.dataset.switchRun === 'compare') {
            this.runCompare();
        } else if (button.dataset.switchRun === 'rank') {
            this.runRank();
        }
    }

    /** What every build of this run is priced and held against */
    _pricingFor(ctx, dto) {
        const buyPrice = memoPrice(defaultBuyPrice);
        const taxRate = saleTaxRateOf(dto, ctx.isSelf) ?? outputTaxRate();
        // Read once; every kit built takes from its own copy
        const base = new Holdings({
            dto,
            isSelf: ctx.isSelf,
            items: ctx.items,
            abilities: ctx.abilities,
            details: ctx.gameData?.itemDetailMap || {},
        });
        const makeHoldings = () => base.clone();
        return { pricing: { gameData: ctx.gameData, isSelf: ctx.isSelf, taxRate, buyPrice }, makeHoldings };
    }

    /**
     * Build a run's kits, then simulate them. Whatever goes wrong is shown in the panel, never dropped.
     * @param {string} label - What is being built, for the error line
     * @param {Function} task - async () → void
     */
    async _guard(label, task) {
        if (this._run || this._building) return;
        const token = {};
        this._buildToken = token;
        this._building = true;
        this._buildStopped = false;
        this._status = 'Building kits…';
        this.render();
        try {
            await task();
        } catch (error) {
            console.error(`[WeaponSwitch] ${label} failed:`, error);
            if (this._buildToken === token) this._status = `${label} failed: ${error?.message || error}`;
        }
        // A build the panel has moved on from (another player opened) leaves the panel alone
        if (this._buildToken !== token) return;
        this._buildToken = null;
        this._building = false;
        if (this._el) this.render();
    }

    /** Compare the current kit with the picked weapon's */
    runCompare() {
        return this._guard('Compare', () => this._runCompare());
    }

    /** Rank one kit per row of {@link switchRows} */
    runRank() {
        return this._guard('Rank', () => this._runRank());
    }

    /**
     * Whether a build started for `run` no longer matches the panel: closed, another player shown, or the owner gone.
     * @param {Object} ctx
     * @param {{hrid: string, match: string, picked: string}} run
     * @returns {boolean}
     */
    _stale(ctx, run) {
        return (
            !this._el ||
            this._hrid !== run.hrid ||
            this._match !== run.match ||
            this._tier !== run.tier ||
            this._zones !== run.zones ||
            this._picked !== run.picked ||
            !ctx.stillOwner(ctx.ownerId)
        );
    }

    async _runCompare() {
        // Who and what this run is for, read before the first await
        const run = {
            hrid: this._hrid,
            match: this._match,
            tier: this._tier,
            zones: this._zones,
            picked: this._picked,
        };
        const ctx = this._getContext(run.hrid);
        if (ctx?.error || !run.picked) {
            this._status = ctx?.error || '';
            return;
        }
        const key = this._key(ctx, 'compare');
        // As it is now: a drop while the kits are built is already a change
        const held = heldState(ctx);
        const dto = ctx.playerDTOs.find((p) => p?.hrid === run.hrid);
        const { pricing, makeHoldings } = this._pricingFor(ctx, dto);
        const built = await buildKitForMatch(dto, [run.picked], ctx.gameData, {
            match: run.match,
            makeHoldings,
            pricing,
            gearFollowsWeapon: true,
        });
        if (this._stale(ctx, run)) return;
        if (!built.kit.ok) {
            this._status =
                built.kit.reason === 'unwearable'
                    ? `Cannot be worn: ${built.kit.unmet.join(', ')}.`
                    : built.kit.reason === 'same_weapon'
                      ? 'Already wearing this weapon.'
                      : 'Not a weapon this panel can switch to.';
            return;
        }
        if (this._buildStopped) {
            this._status = 'Stopped.';
            return;
        }
        this._building = false;
        const result = {
            mode: 'compare',
            held,
            gameData: ctx.gameData,
            currentDto: dto,
            kit: built.kit,
            cost: built.cost,
            budget: built.budget || null,
            match: run.match,
            zones: run.zones,
            metrics: null,
            hours: Math.max(MIN_SWITCH_HOURS, ctx.hours || 0),
            stopped: false,
        };
        this._results.set(key, result);
        await this._simulate(ctx, run.hrid, key, result, [
            { key: 'current', dto },
            { key: 'switched', dto: built.kit.dto },
        ]);
    }

    async _runRank() {
        const run = {
            hrid: this._hrid,
            match: this._match,
            tier: this._tier,
            zones: this._zones,
            picked: this._picked,
        };
        const ctx = this._getContext(run.hrid);
        if (ctx?.error) {
            this._status = ctx.error;
            return;
        }
        const key = this._key(ctx, 'rank');
        // As it is now: a drop while the kits are built is already a change
        const held = heldState(ctx);
        const slice = buildSlicer();
        const dto = ctx.playerDTOs.find((p) => p?.hrid === run.hrid);
        const { pricing, makeHoldings } = this._pricingFor(ctx, dto);
        const current = currentWeapon(dto, ctx.gameData);
        const choices = switchRows(dto, ctx.gameData, run.tier);
        // The worn kit names its hand when its style's other hand is ranked beside it
        const wornSplit = choices.some((choice) => choice.styleKey === current?.styleKey);
        const rows = [
            {
                key: 'current',
                current: true,
                kit: { dto },
                weaponName: current ? itemName(ctx.gameData, current.hrid, current.enhancementLevel) : 'No weapon',
                styleLabel: current ? rowLabel(current.styleKey, wornSplit ? current.slot : null) : '—',
            },
        ];
        for (const { key: rowKey, styleKey, hand, label } of choices) {
            // One row at a time, the page given a frame when a slice runs long
            await slice();
            if (this._stale(ctx, run)) return;
            if (this._buildStopped) {
                this._status = 'Stopped.';
                return;
            }
            const pick = weaponsForStyle(dto, ctx.gameData, styleKey, {
                match: run.match,
                tier: run.tier,
                hand,
                makeHoldings,
                buyPrice: pricing.buyPrice,
            });
            if (!pick.weapons.length) {
                const unwearable = pick.unwearable.map((w) => `${w.name} needs ${w.unmet.join(', ')}`).join('; ');
                const reason = unwearable
                    ? `Cannot be worn: ${unwearable}`
                    : `Not offered: ${pick.reason || 'no weapon'}`;
                rows.push({ key: rowKey, styleLabel: label, kit: null, reason });
                continue;
            }
            const built = await buildKitForMatch(dto, pick.weapons, ctx.gameData, {
                match: run.match,
                makeHoldings,
                pricing,
                slice,
            });
            if (this._stale(ctx, run)) return;
            if (!built.kit.ok) {
                rows.push({
                    key: rowKey,
                    styleLabel: label,
                    kit: null,
                    reason: `Not offered: ${built.kit.reason}`,
                });
                continue;
            }
            rows.push({
                key: rowKey,
                styleLabel: label,
                weaponName: itemName(ctx.gameData, built.kit.weapon.hrid, built.kit.weapon.level, true),
                kit: built.kit,
                cost: built.cost,
                budget: built.budget || null,
            });
        }
        const kits = rows.filter((r) => r.kit).map((r) => ({ key: r.key, dto: r.kit.dto }));
        const result = {
            mode: 'rank',
            held,
            gameData: ctx.gameData,
            rows,
            match: run.match,
            tier: run.tier,
            zones: run.zones,
            metrics: new Map(),
            hours: Math.max(MIN_SWITCH_HOURS, ctx.hours || 0),
            stopped: false,
            done: 0,
            total: kits.length,
        };
        // Only the current kit to run: nothing to rank it against, so only the greyed rows are shown
        if (kits.length < 2) {
            result.rows = rows.filter((r) => !r.kit);
            result.total = 0;
            this._results.set(key, result);
            this._status = '';
            return;
        }
        this._building = false;
        this._results.set(key, result);
        await this._simulate(ctx, run.hrid, key, result, kits);
    }

    /**
     * Run the kits, with progress and Stop; the result is filed under `key`.
     * @param {Object} ctx
     * @param {string} playerHrid - The player switched, as the run read it before any await
     * @param {string} key
     * @param {Object} result
     * @param {Array<Object>} kits
     */
    /**
     * The all-zones run: every kit on every zone it clears, rows filled as each kit's zones end.
     * @private
     */
    async _sweep(ctx, playerHrid, key, result, kits, run, saleTaxRate) {
        const zones = ctx.sweepZones || [];
        const concurrency = Math.max(1, maxConcurrentSims());
        Object.assign(result, {
            sweep: new Map(),
            zonesTotal: zones.length,
            zoneNames: Object.fromEntries(zones.map((z) => [z.zoneHrid, z.name || z.zoneHrid])),
            hours: Math.max(MIN_SWITCH_HOURS, ctx.sweepHours || 0),
            done: 0,
            total: kits.length,
        });
        const chains = kits.length * zones.length;
        this._status = `Simulating zones: 0 of ${chains} (${kits.length} kits × ${zones.length} zones)…`;
        this.render();
        try {
            const out = await runZoneSweep({
                seed: this._seedFor(playerHrid),
                gameData: ctx.gameData,
                playerDTOs: ctx.playerDTOs,
                playerHrid,
                kits,
                zones,
                hours: ctx.sweepHours,
                communityBuffs: ctx.communityBuffs,
                saleTaxRate,
                signal: run.controller.signal,
                concurrency,
                workersPerRun: workersPerRun(concurrency),
                onProgress: ({ chainsDone, runs }) => {
                    if (this._run !== run) return;
                    this._status = `Simulating zones: ${chainsDone} of ${chains} (${kits.length} kits × ${zones.length} zones, ${runs} runs)…`;
                    this.render();
                },
                onKitDone: (kitKey, figures) => {
                    if (this._run !== run) return;
                    result.sweep.set(kitKey, { figures: [...figures], complete: true });
                    result.done = result.sweep.size;
                    this.render();
                },
            });
            if (this._run !== run || !ctx.stillOwner(ctx.ownerId)) return;
            // A kit stopped part way keeps the zones it finished, marked as such
            for (const [kitKey, figures] of out.figures) {
                if (!result.sweep.has(kitKey) && figures.length) {
                    result.sweep.set(kitKey, { figures: [...figures], complete: false });
                }
            }
            result.stopped = out.stopped;
            result.done = [...result.sweep.values()].filter((entry) => entry.complete).length;
            this._status = out.stopped && result.mode !== 'rank' ? 'Stopped.' : '';
        } catch (error) {
            if (this._run !== run) return;
            console.error('[WeaponSwitch] Zone sweep failed:', error);
            // The other lanes' runs are stopped too
            run.controller.abort();
            this._status = `Simulation error: ${error.message || error}`;
            this._results.delete(key);
        } finally {
            if (this._run === run) this._run = null;
        }
        if (this._el) this.render();
    }

    async _simulate(ctx, playerHrid, key, result, kits) {
        const controller = new AbortController();
        const run = { controller, key };
        this._run = run;
        // A Stop pressed while the kits were still being built has no run to abort yet: carry it over
        if (this._buildStopped) controller.abort();
        const concurrency = Math.max(1, Math.min(kits.length, maxConcurrentSims()));
        this._status = `Simulating 0 of ${kits.length}…`;
        this.render();
        const saleTaxRate = saleTaxRateOf(
            ctx.playerDTOs.find((p) => p?.hrid === playerHrid),
            ctx.isSelf
        );
        if (result.zones === 'all') {
            await this._sweep(ctx, playerHrid, key, result, kits, run, saleTaxRate);
            return;
        }
        try {
            const out = await runSwitchSims({
                seed: this._seedFor(playerHrid),
                gameData: ctx.gameData,
                playerDTOs: ctx.playerDTOs,
                playerHrid,
                kits,
                zoneHrid: ctx.zoneHrid,
                difficultyTier: ctx.difficultyTier,
                hours: ctx.hours,
                communityBuffs: ctx.communityBuffs,
                saleTaxRate,
                signal: controller.signal,
                concurrency,
                workersPerRun: workersPerRun(concurrency),
                onProgress: ({ done, total, key: kitKey, metrics }) => {
                    if (this._run !== run) return;
                    result.done = done;
                    // Each kit's figures go on its row as it finishes
                    if (kitKey && metrics) {
                        result.metrics = result.metrics || new Map();
                        result.metrics.set(kitKey, metrics);
                    }
                    this._status = `Simulating ${done} of ${total}…`;
                    this.render();
                },
            });
            if (this._run !== run || !ctx.stillOwner(ctx.ownerId)) return;
            result.metrics = out.metrics;
            result.stopped = out.stopped;
            result.done = out.metrics.size;
            // A ranking says where it stopped under its table; a comparison says it here
            this._status = out.stopped && result.mode !== 'rank' ? 'Stopped.' : '';
        } catch (error) {
            if (this._run !== run) return;
            console.error('[WeaponSwitch] Simulation failed:', error);
            // The other lanes' runs are stopped too
            run.controller.abort();
            this._status = `Simulation error: ${error.message || error}`;
            this._results.delete(key);
        } finally {
            if (this._run === run) this._run = null;
        }
        if (this._el) this.render();
    }
}
