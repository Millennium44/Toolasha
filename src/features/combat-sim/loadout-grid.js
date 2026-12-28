/**
 * The loadouts by planets grid: one All Zones sweep per ticked loadout, read as
 * "each loadout's best tier in each zone". Pure — the runs, the prices and the
 * DOM belong to the caller.
 */

const NS_PER_HOUR = 3600 * 1e9;

/**
 * Column headings. Two loadouts can share a name, so a repeat gets a number.
 * @param {string[]} names - In column order
 * @returns {string[]}
 */
export function columnLabels(names) {
    const total = new Map();
    for (const name of names) total.set(name, (total.get(name) || 0) + 1);
    const seen = new Map();
    return names.map((name) => {
        if (total.get(name) === 1) return name;
        const n = (seen.get(name) || 0) + 1;
        seen.set(name, n);
        return `${name} (${n})`;
    });
}

/**
 * The zones of a sweep, one each, in the order asked for.
 * @param {Array<{zoneHrid: string, difficultyTier: number, name: string}>} requested - Every zone and tier asked for
 * @returns {Array<{zoneHrid: string, name: string, tiers: number[]}>}
 */
export function gridZones(requested) {
    const zones = new Map();
    for (const { zoneHrid, difficultyTier, name } of requested) {
        if (!zones.has(zoneHrid)) zones.set(zoneHrid, { zoneHrid, name, tiers: [] });
        zones.get(zoneHrid).tiers.push(difficultyTier);
    }
    return [...zones.values()];
}

/**
 * The pieces of a loadout that are no longer owned at any level.
 * @param {Array<{itemHrid: string}>} pieces - The loadout's gear
 * @param {Map<string, number>} owned - Item hrid to best level owned; empty means the inventory is not known
 * @param {(hrid: string) => string} [resolveHrid] - Maps a renamed item to its current hrid
 * @returns {string[]} The missing item hrids, each once
 */
export function missingPieces(pieces, owned, resolveHrid = (hrid) => hrid) {
    if (!owned?.size) return [];
    const missing = new Set();
    for (const piece of pieces || []) {
        if (!piece?.itemHrid) continue;
        if (!owned.has(piece.itemHrid) && !owned.has(resolveHrid(piece.itemHrid))) missing.add(piece.itemHrid);
    }
    return [...missing];
}

/**
 * One simmed zone and tier read for the player, the way the All Zones table reads it.
 *
 * Profit is bounded by market volume as the table bounds it. A run with no
 * revenue has no profit figure — null, never 0.
 *
 * @param {{simResult: Object, revenue: Object|null}} entry
 * @param {Object} options
 * @param {string} options.playerHrid
 * @param {number} options.hours - Used when the result does not state its own simulated time
 * @param {(args: {goldPerHour: number, sells: Array}) => {capped: boolean, goldPerHour: number, limit: *}} [options.cap]
 * @returns {Object} `{xpPerHour, profitPerDay, deathsPerHour, unpricedDrops, unpricedCosts, estimated, liquidityLimit}`
 */
export function entryFigures(entry, { playerHrid, hours, cap }) {
    const sim = entry.simResult;
    const simHours = (sim.simulatedTime || 0) / NS_PER_HOUR || hours;
    const xp = Object.values(sim.experienceGained?.[playerHrid] || {}).reduce((sum, v) => sum + v, 0);
    const revenue = entry.revenue;
    let profitPerHour = Number.isFinite(revenue?.netPerHour) ? revenue.netPerHour : null;
    let liquidityLimit = null;
    if (profitPerHour !== null && cap) {
        const sells = (revenue.dropEntries || [])
            .filter((drop) => drop?.itemHrid && Number(drop.countPerHour) > 0)
            .map((drop) => ({ itemHrid: drop.itemHrid, name: drop.name || null, unitsPerHour: drop.countPerHour }));
        try {
            const capped = cap({ goldPerHour: profitPerHour, sells });
            if (capped?.capped) {
                profitPerHour = capped.goldPerHour;
                liquidityLimit = capped.limit;
            }
        } catch (error) {
            console.error('[CombatSimUI] Bounding a grid cell by market volume failed:', error);
        }
    }
    return {
        xpPerHour: xp / simHours,
        profitPerDay: profitPerHour === null ? null : profitPerHour * 24,
        deathsPerHour: (sim.deaths?.[playerHrid] || 0) / simHours,
        unpricedDrops: [...(revenue?.unpricedDrops || []), ...(revenue?.partialDrops || [])],
        unpricedCosts: [...(revenue?.unpricedConsumables || []), ...(revenue?.unpricedKeys || [])],
        estimated: revenue?.estimatedConsumables || [],
        liquidityLimit,
    };
}

/**
 * One loadout in one zone: its best tier for the measure, or why there is no figure.
 */
function buildCell(column, zone, { measure, playerHrid, hours, cap }) {
    if (column.status !== 'done') return { kind: column.status };

    const entries = column.entries.filter((e) => e.zoneHrid === zone.zoneHrid);
    const failed = column.failed.filter((f) => f.zoneHrid === zone.zoneHrid).length;
    const skipped = Math.max(0, zone.tiers.length - entries.length - failed);
    if (!entries.length) return { kind: failed ? 'failed' : 'no-result', failed, skipped };

    const key = measure === 'profit' ? 'profitPerDay' : 'xpPerHour';
    const figured = entries
        .map((entry) => ({ entry, figures: entryFigures(entry, { playerHrid, hours, cap }) }))
        .filter((c) => c.figures[key] !== null)
        .sort((a, b) => b.figures[key] - a.figures[key] || a.entry.tier - b.entry.tier);
    if (!figured.length) return { kind: 'no-price', failed, skipped };

    const { entry, figures } = figured[0];
    return {
        kind: 'ok',
        tier: entry.tier,
        value: figures[key],
        figures,
        entry,
        failed,
        skipped,
        unfigured: entries.length - figured.length,
        best: false,
    };
}

/**
 * The grid for one measure.
 *
 * The best cell of a row is marked only when at least two loadouts have a
 * figure there, and every cell tied for it is marked. A row where nobody gains
 * any XP has no best.
 *
 * @param {Object} run - `{columns, zones, playerHrid, hours}`
 * @param {'xp'|'profit'} measure
 * @param {Object} [options] - `cap`, see {@link entryFigures}
 * @returns {Array<{zone: Object, cells: Object[]}>} A row per zone, a cell per column
 */
export function buildGrid(run, measure, { cap } = {}) {
    return run.zones.map((zone) => {
        const cells = run.columns.map((column) =>
            buildCell(column, zone, { measure, playerHrid: run.playerHrid, hours: run.hours, cap })
        );
        const figured = cells.filter((cell) => cell.kind === 'ok');
        if (figured.length >= 2) {
            const top = Math.max(...figured.map((cell) => cell.value));
            if (measure === 'profit' || top > 0) {
                for (const cell of figured) cell.best = cell.value === top;
            }
        }
        return { zone, cells };
    });
}
