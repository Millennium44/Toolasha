/**
 * The Bestiary route planner: given a time budget, which zones in which order
 * earn the most Bestiary points.
 *
 * Points land on powers of ten of each monster's Bestiary credit count (see
 * `bestiary.js`, whose {@link creditsPerKill} explains why a credit is not a
 * kill), so a zone is worth the most while one of its monsters is
 * close to a threshold and worth very little the moment it crosses one — the
 * next threshold is ten times further away. A single zone held for a whole
 * day therefore wastes most of the day; a route that hops to whichever zone
 * has the nearest threshold does not.
 *
 * The planner is that hop, repeated: pick the zone whose next point arrives
 * soonest at its simulated credit rates from the current counts, fight there
 * until that point lands, advance every count the zone touches, and go again
 * until the budget is spent. On its own that is short-sighted — a zone whose
 * monsters cross three thresholds within the hour loses to one that crosses a
 * single threshold a minute sooner — so {@link bestSplit} also looks for the
 * best way to share the whole budget out between zones, and the plan uses that
 * whenever the hops fall behind it by more than the player's tolerance. The
 * best single zone is reported for comparison.
 *
 * The same planner answers the question the other way round: given a points
 * target and no clock, run until the target is crossed and report how long it
 * took and where the time went.
 *
 * The walk itself is pure: everything it needs is an argument and nothing is
 * read from the game. The one thing that is not is the fight-count padding
 * applied to the finished segments, which defaults its confidence, its flat
 * floor and its boss test from the player's settings and the game data —
 * every one of them overridable by argument, which is how the tests keep the
 * whole thing pure.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import { getSettingDefinition } from '../core/settings-schema.js';
import { pointsFromCount, nextPointCount, creditsPerKill } from './bestiary.js';
import { padFightCount } from './fight-confidence.js';
import { expectedSpawnsPerClear } from './spawn-expectation.js';

/** A guard against a pathological input looping forever */
const MAX_STEPS = 20_000;

/**
 * The hours a points-target plan is allowed to reach before it gives up.
 *
 * Points never stop being earnable — the next power of ten is always finite —
 * so "unreachable" is a statement about patience, not about mathematics. A
 * century of fighting is not an answer anybody wanted.
 */
const MAX_PLAN_HOURS = 1e6;

/** The loosest tolerance that still counts for something; at it the Score decides and pace never does */
const MAX_TOLERANCE_FRACTION = 0.99;

/**
 * The soonest point a zone reaches from the current counts.
 * @param {Object} creditsPerHour - monsterHrid → credits/hour
 * @param {Object} counts - monsterHrid → current count (may be fractional mid-plan)
 * @returns {{hours: number, monsterHrid: string|null}} `hours` is Infinity when the zone earns nothing
 */
function soonestPoint(creditsPerHour, counts) {
    let best = { hours: Infinity, monsterHrid: null };
    for (const [hrid, rate] of Object.entries(creditsPerHour || {})) {
        const perHour = Number(rate) || 0;
        if (!(perHour > 0)) continue;
        const count = Math.max(0, Number(counts[hrid]) || 0);
        const hours = (nextPointCount(count) - count) / perHour;
        if (hours < best.hours) best = { hours, monsterHrid: hrid };
    }
    return best;
}

/**
 * Advance the counts a zone touches by `hours` of fighting there, and say
 * what that did for the Bestiary.
 *
 * `snap` is the monster whose threshold ends this step: its count is set to
 * the threshold exactly rather than computed from rate × time, so floating
 * point never leaves it at 9.999999 and charges the point twice.
 *
 * @returns {{points: number, monsters: Array}} monsters: {monsterHrid, from, fromExact, count, to, reached}
 */
function advance(creditsPerHour, counts, hours, snap) {
    let points = 0;
    const monsters = [];
    for (const [hrid, rate] of Object.entries(creditsPerHour || {})) {
        const perHour = Number(rate) || 0;
        if (!(perHour > 0)) continue;
        const from = Math.max(0, Number(counts[hrid]) || 0);
        const nextAt = nextPointCount(from);
        let count = from + perHour * hours;
        if (hrid === snap) count = nextAt;
        counts[hrid] = count;
        const gained = pointsFromCount(count) - pointsFromCount(from);
        points += gained;
        const reached = gained > 0;
        monsters.push({
            monsterHrid: hrid,
            // The same allowance the points use: 9.99999999999998 is shown as the 10 it is paid as
            from: Math.floor(from + 1e-9),
            // The unrounded start: a party's credits are fractional, and what is left to earn is counted from it
            fromExact: from,
            count,
            // The highest threshold crossed, or the one still ahead
            to: reached ? nextPointCount(count) / 10 : nextAt,
            reached,
            points: gained,
        });
    }
    // Crossings first, nearest-next-threshold after, so a cell that shows the
    // first few names shows the ones that mattered
    monsters.sort((a, b) => {
        if (a.reached !== b.reached) return a.reached ? -1 : 1;
        if (a.reached) return b.points - a.points;
        return a.to - a.count - (b.to - b.count);
    });
    return { points, monsters };
}

/**
 * The points one zone earns held for the whole budget.
 * @returns {number}
 */
function singleZonePoints(creditsPerHour, counts, hours) {
    let points = 0;
    for (const [hrid, rate] of Object.entries(creditsPerHour || {})) {
        const perHour = Number(rate) || 0;
        if (!(perHour > 0)) continue;
        const count = Math.max(0, Number(counts[hrid]) || 0);
        points += pointsFromCount(count + perHour * hours) - pointsFromCount(count);
    }
    return points;
}

/**
 * How long one zone, held alone, takes to earn `target` points.
 *
 * The same crossing-by-crossing walk the route does, with the zone choice
 * removed: advance to whichever of the zone's own monsters reaches its next
 * threshold soonest, bank what that crossing is worth, repeat.
 *
 * @param {Object} creditsPerHour - monsterHrid → credits/hour
 * @param {Object} counts - monsterHrid → current count
 * @param {number} target - Points wanted
 * @returns {number|null} Hours, or null when the zone never gets there inside the safety cap
 */
function singleZoneHoursToTarget(creditsPerHour, counts, target) {
    if (!(target > 0)) return 0;
    const state = [];
    for (const [hrid, rate] of Object.entries(creditsPerHour || {})) {
        const perHour = Number(rate) || 0;
        if (!(perHour > 0)) continue;
        // `counts` here is the route's own `start`, which is fractional — flooring
        // it would make this comparison start from a different number than the
        // route it is being compared against.
        const rawCount = Number(counts[hrid]);
        state.push({ perHour, count: Number.isFinite(rawCount) ? Math.max(0, rawCount) : 0 });
    }
    if (!state.length) return null;

    let elapsed = 0;
    let points = 0;
    for (let step = 0; step < MAX_STEPS; step += 1) {
        let soonest = Infinity;
        let winner = null;
        let winnerAt = 0;
        for (const monster of state) {
            const at = nextPointCount(monster.count);
            const hoursToIt = (at - monster.count) / monster.perHour;
            if (hoursToIt < soonest) {
                soonest = hoursToIt;
                winner = monster;
                winnerAt = at;
            }
        }
        if (!winner || !Number.isFinite(soonest)) return null;
        if (elapsed + soonest > MAX_PLAN_HOURS) return null;
        for (const monster of state) {
            const from = monster.count;
            monster.count = monster === winner ? winnerAt : from + monster.perHour * soonest;
            points += pointsFromCount(monster.count) - pointsFromCount(from);
        }
        elapsed += soonest;
        if (points >= target) return elapsed;
    }
    return null;
}

/**
 * The most steps {@link bestSplit} may take, a few milliseconds of work. Zones are tried best pace first, so when
 * it runs out the split is the best over the zones that got a turn, and the hops are still there to beat it.
 */
const MAX_SPLIT_STEPS = 500_000;

/**
 * Every moment a zone earns points, from the given counts, with the points earned by then.
 * @param {Array<{id: number, rate: number}>} rates - The zone's monsters with their credits per hour, all above 0
 * @param {Float64Array} counts - Credits so far, by monster id
 * @param {number} limit - Hours to look ahead
 * @returns {Array<{hours: number, points: number}>} Soonest first; `points` is the running total
 */
function crossingsWithin(rates, counts, limit) {
    const crossings = [];
    for (const { id, rate } of rates) {
        const from = counts[id];
        let worth = pointsFromCount(from);
        for (let at = nextPointCount(from); (at - from) / rate <= limit; at *= 10) {
            const after = pointsFromCount(at);
            crossings.push({ hours: (at - from) / rate, points: after - worth });
            worth = after;
        }
    }
    crossings.sort((a, b) => a.hours - b.hours);
    let points = 0;
    for (const crossing of crossings) {
        points += crossing.points;
        crossing.points = points;
    }
    return crossings;
}

/**
 * How to share a time budget out between the zones for the most points, or reach a points target soonest.
 *
 * Only the total time in each zone matters to what the budget earns, not the order, and a stay is only worth ending
 * at a crossing. So zones are taken one at a time, and for every points total the quickest way there is kept: with
 * no monster in two zones that is exact. Zones that share monsters are handled by counting the credits the earlier
 * stays already earned, which is close but not exact: only the quickest way to each total is carried on, and a stay
 * that would stop just short of a crossing for another zone to finish is not tried.
 *
 * @param {Array<Object>} zones - Zones that earn something
 * @param {Object} start - monsterHrid → credits so far
 * @param {number} limit - The most hours to use
 * @param {number} target - Points wanted, or Infinity for as many as fit
 * @returns {Array<{zone: Object, hours: number}>|null} The stays, or null when nothing earns a point in time (or the
 *   target is out of reach)
 */
function bestSplit(zones, start, limit, target = Infinity) {
    const ids = new Map();
    const idOf = (hrid) => {
        if (!ids.has(hrid)) ids.set(hrid, ids.size);
        return ids.get(hrid);
    };
    // Of two rows with the same monsters (one zone at two tiers), one that is slower at every one is never worth a stay
    const byMonsters = new Map();
    for (const zone of zones) {
        const rates = Object.entries(zone.creditsPerHour)
            .map(([hrid, rate]) => ({ id: idOf(hrid), rate: Number(rate) || 0 }))
            .filter(({ rate }) => rate > 0)
            .sort((a, b) => a.id - b.id);
        const key = rates.map(({ id }) => id).join();
        const rivals = byMonsters.get(key) || [];
        const slower = (a, b) => a.every(({ rate }, i) => rate <= b[i].rate);
        if (rivals.some((rival) => slower(rates, rival.rates))) continue;
        byMonsters.set(key, [...rivals.filter((rival) => !slower(rival.rates, rates)), { zone, rates }]);
    }
    const startCounts = new Float64Array(ids.size);
    for (const [hrid, id] of ids) startCounts[id] = start[hrid] || 0;

    const rows = [...byMonsters.values()].flat();
    for (const row of rows) {
        row.crossings = crossingsWithin(row.rates, startCounts, limit);
        row.pace = row.crossings.reduce((best, c) => Math.max(best, c.points / c.hours), 0);
    }
    rows.sort((a, b) => b.pace - a.pace);
    rows.forEach((row, index) => (row.index = index));
    for (const row of rows) {
        const own = new Set(row.rates.map(({ id }) => id));
        row.shares = rows.map((other) => other.rates.some(({ id }) => own.has(id)));
        row.sharing = row.shares.filter(Boolean).length > 1;
    }

    // The quickest way found to each points total, fewest points first; more points always take longer
    let quickest = [{ points: 0, hours: 0, row: null, stay: 0, before: null }];
    let steps = 0;
    // A second look lets a zone go again once another has moved a monster they share
    for (const row of [...rows, ...rows.filter(({ sharing }) => sharing)]) {
        if (steps > MAX_SPLIT_STEPS) break;
        const best = [];
        for (const way of quickest) best[way.points] = way;
        // What this zone still has to earn depends only on the last stay that moved one of its monsters
        const crossingsAfter = new Map();
        for (const way of quickest) {
            let last = way;
            while (last.row && !row.shares[last.row.index]) {
                last = last.before;
                steps += 1;
            }
            let crossings = last.row ? crossingsAfter.get(last) : row.crossings;
            if (!crossings) {
                const counts = startCounts.slice();
                for (let at = last; at.row; at = at.before) {
                    for (const { id, rate } of at.row.rates) counts[id] += rate * at.stay;
                    steps += at.row.rates.length;
                }
                crossings = crossingsWithin(row.rates, counts, limit - last.hours);
                crossingsAfter.set(last, crossings);
                // Working them out costs far more than reading them
                steps += 20 * (crossings.length + row.rates.length);
            }
            for (const crossing of crossings) {
                const hours = way.hours + crossing.hours;
                if (hours > limit) break;
                steps += 1;
                const points = Math.min(target, way.points + crossing.points);
                if (!best[points] || hours < best[points].hours) {
                    best[points] = { points, hours, row, stay: crossing.hours, before: way };
                }
                if (points >= target) break;
            }
        }
        quickest = [];
        let soonest = Infinity;
        for (let points = best.length - 1; points >= 0; points -= 1) {
            if (!best[points] || !(best[points].hours < soonest)) continue;
            soonest = best[points].hours;
            quickest.push(best[points]);
        }
        quickest.reverse();
    }

    const chosen = quickest[quickest.length - 1];
    if (!chosen.row || (Number.isFinite(target) && chosen.points < target)) return null;
    const stays = [];
    for (let at = chosen; at.row; at = at.before) stays.push({ zone: at.row.zone, hours: at.stay });
    return stays.reverse();
}

/**
 * A run's length in milliseconds, whichever field the recording route used.
 *
 * A local copy rather than an import: this module is a pure util and the
 * dungeon run history lives in a feature bundle, which a util may not reach
 * into. Two lines of field-picking is cheaper than that dependency.
 *
 * @param {Object} run - A stored dungeon run
 * @returns {number|null}
 */
function runDurationMs(run) {
    const ms = Number(run?.duration ?? run?.totalTime);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * The median of a list of numbers, ignoring anything that is not one.
 * @param {Array<number>} values - Samples
 * @returns {number|null}
 */
function middle(values) {
    const sorted = (values || []).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * The tier a stored run was recorded at, or null when it has none.
 *
 * Runs saved before the tracker stored tiers, and chat backfills of a dungeon
 * that was not running, hold `tier: null`, and `Number(null)` is 0: comparing
 * through a bare `Number()` files every one of them under T0.
 *
 * @param {Object} run - A stored dungeon run
 * @returns {number|null}
 */
export function runTierOf(run) {
    const raw = run?.tier;
    if (raw === null || raw === undefined || raw === '') return null;
    const tier = Number(raw);
    return Number.isInteger(tier) && tier >= 0 ? tier : null;
}

/**
 * Restate a dungeon's simulated credit rates at the clear time you actually get.
 *
 * The simulator clears a dungeon at the pace of a party that never hesitates
 * and never re-stocks; the run history knows what the door really costs. What
 * changes between the two is the *pace*, so the honest restatement is a time
 * stretch: every rate, kills and clears alike, times `simClearSeconds /
 * yourClearSeconds`. Kills per clear come out exactly as the sim had them.
 *
 * The sim's side of that ratio must be the time one clean clear takes
 * (`dungeonCleanClearTimeTotal / dungeonCleanClearCount`), not simulated hours
 * over completions. The two agree only for a run that never wiped. For one that
 * did, hours-per-completion charges every failed attempt to the few clears that
 * finished, and the old per-clear inventory built on it (credits per hour over
 * completions per hour) handed every kill from those failed attempts to the
 * clears as well — a dungeon completed a handful of times a day came out as a
 * clear worth dozens of bosses, and at your real clear time the plan crossed
 * thresholds in three hours that the table put a day away.
 *
 * Only runs at the same tier set your pace. Another tier's runs are not a
 * stand-in: a T0 clear is several times faster than a T2 one, and applying it
 * to T2 inflated every T2 rate by that factor. With no runs at the tier, the
 * sim's own pace stands, and `source` says so.
 *
 * @param {Object} input
 * @param {Object} input.creditsPerHour - The sim's Bestiary credits per hour by monster
 * @param {number} input.simClearsPerHour - The sim's completions per simulated hour
 * @param {number} [input.simClearSeconds] - One clean simulated clear, in seconds. Omitted: `3600 /
 *   simClearsPerHour`, which is only right for a run that never wiped — a caller whose run did wipe and
 *   has no clean clear to offer should pass no `runs`, so nothing is rescaled
 * @param {Array<Object>} [input.runs] - Recorded runs for this dungeon (`{tier, duration|totalTime}`)
 * @param {number|null} [input.tier] - The tier being rescaled
 * @returns {{creditsPerHour: Object, clearsPerHour: number, clearSeconds: number,
 *   source: 'measured'|'sim', runs: number}|null} Null when the sim never cleared it
 */
export function rescaleDungeonRates({
    creditsPerHour = {},
    simClearsPerHour = 0,
    simClearSeconds = null,
    runs = [],
    tier = null,
} = {}) {
    const simClears = Number(simClearsPerHour) || 0;
    if (!(simClears > 0)) return null;

    const rates = {};
    for (const [hrid, rate] of Object.entries(creditsPerHour || {})) {
        const perHour = Number(rate) || 0;
        if (perHour > 0) rates[hrid] = perHour;
    }
    if (!Object.keys(rates).length) return null;

    const given = Number(simClearSeconds);
    const simSeconds = Number.isFinite(given) && given > 0 ? given : 3600 / simClears;

    const all = (Array.isArray(runs) ? runs : []).filter(Boolean);
    const sameTier = Number.isInteger(tier) ? all.filter((run) => runTierOf(run) === tier) : [];
    const tierDurations = sameTier.map(runDurationMs).filter((ms) => ms !== null);

    let source = 'sim';
    let sampled = 0;
    let clearSeconds = simSeconds;
    if (tierDurations.length) {
        source = 'measured';
        sampled = tierDurations.length;
        clearSeconds = middle(tierDurations) / 1000;
    }
    if (!(clearSeconds > 0)) return null;

    const stretch = simSeconds / clearSeconds;
    const scaled = {};
    for (const [hrid, perHour] of Object.entries(rates)) scaled[hrid] = perHour * stretch;
    return { creditsPerHour: scaled, clearsPerHour: simClears * stretch, clearSeconds, source, runs: sampled };
}

/**
 * A dungeon's definition from the game data.
 * @param {string} actionHrid - The dungeon action
 * @returns {Object|null} `combatZoneInfo.dungeonInfo`, null when it cannot be read
 */
function dungeonInfoFor(actionHrid) {
    try {
        return dataManager.getActionDetails?.(actionHrid)?.combatZoneInfo?.dungeonInfo || null;
    } catch (error) {
        console.error('[BestiaryPlan] Reading a dungeon definition failed:', error);
        return null;
    }
}

/**
 * A dungeon's credit rates from your own clear time and the dungeon's definition,
 * for a dungeon the simulator wipes in or never finished.
 *
 * {@link rescaleDungeonRates} cannot serve that case: it stretches the sim's
 * rates, and a sim that wipes may have no clean clear to stretch from, while its
 * kill rates include failed attempts that never reached the later waves or the boss.
 * So nothing is taken from the simulation here. Kills per clear are what the
 * spawn tables say a clear contains ({@link expectedSpawnsPerClear}), clears per
 * hour are your median clear at this tier, and a kill is credited at the tier the
 * monster actually has, the dungeon's plus the spawn's own, split by the party.
 *
 * It counts your clears and nothing else, so on its own it assumes every attempt
 * clears. A caller holding recorded failures scales the answer by
 * {@link clearTimeShare}, and otherwise has to say so on the row.
 *
 * @param {Object} input
 * @param {Array<Object>} input.runs - This dungeon's runs, already narrowed to this party
 * @param {number} input.tier - The tier being planned
 * @param {number} input.partySize - Players sharing each kill
 * @param {string} [input.actionHrid] - The dungeon, to read its definition from the game data
 * @param {Object} [input.dungeonInfo] - The definition itself; read from `actionHrid` when omitted
 * @returns {{creditsPerHour: Object, creditsPerKillByMonster: Object, clearsPerHour: number,
 *   clearSeconds: number, runs: number}|null} Null when no run at this tier has a duration, or
 *   the definition gives no credits
 */
export function dungeonRatesFromRuns({ runs = [], tier = null, partySize = 1, actionHrid = null, dungeonInfo = null }) {
    if (!Number.isInteger(tier)) return null;
    const durations = (Array.isArray(runs) ? runs : [])
        .filter((run) => run && runTierOf(run) === tier)
        .map(runDurationMs)
        .filter((ms) => ms !== null);
    if (!durations.length) return null;

    const clearSeconds = middle(durations) / 1000;
    if (!(clearSeconds > 0)) return null;
    const clearsPerHour = 3600 / clearSeconds;

    const spawns = expectedSpawnsPerClear(dungeonInfo || dungeonInfoFor(actionHrid), actionHrid);
    const rates = {};
    const perKill = {};
    for (const [hrid, bySpawnTier] of Object.entries(spawns)) {
        let credits = 0;
        let bodies = 0;
        for (const [spawnTier, count] of Object.entries(bySpawnTier)) {
            credits += count * creditsPerKill({ difficultyTier: tier + Number(spawnTier), partySize });
            bodies += count;
        }
        if (!(credits > 0)) continue;
        rates[hrid] = credits * clearsPerHour;
        perKill[hrid] = credits / bodies;
    }
    if (!Object.keys(rates).length) return null;
    return {
        creditsPerHour: rates,
        creditsPerKillByMonster: perKill,
        clearsPerHour,
        clearSeconds,
        runs: durations.length,
    };
}

/**
 * How many of your clears fall inside the window failures were being recorded in.
 *
 * Failures are recorded only once the player opts in, so clears from before the first recorded failure say
 * nothing about how often you fail. They count only if no clear has come since (then all of them do).
 *
 * @param {Array<Object>} clears - Clears at this tier and party
 * @param {Array<Object>} fails - Failed attempts at this tier and party
 * @returns {number}
 */
export function clearsSinceFirstFailure(clears, fails) {
    const all = clears || [];
    const at = (run) => new Date(run?.timestamp).getTime();
    const failTimes = (fails || []).map(at).filter(Number.isFinite);
    const since = failTimes.length ? Math.min(...failTimes) : -Infinity;
    const recent = all.filter((run) => !(at(run) < since)).length;
    return recent || all.length;
}

/**
 * The share of your dungeon time that goes to clears, from the failures you recorded.
 *
 * Your clear rate is clears over the time they and the failures took, which is the
 * clears-only rate times this: clears x clear time / (clears x clear time + the
 * failures' durations). A failure with no duration is charged one clear's time.
 *
 * Kills during failed attempts are not credited, because how far each got is not
 * known per monster, so with failures on record the rate reads slightly low.
 *
 * Failures are recorded only once the player opts in, so clears from before the
 * first recorded failure say nothing about how often you fail: 300 old clears would
 * hide a recent run of wipes. They count only if no clear has come since.
 *
 * @param {Array<Object>} clears - Clears at this tier and party
 * @param {Array<Object>} fails - Failed attempts at this tier and party
 * @param {number} clearSeconds - The clear time the rate being scaled uses
 * @returns {number} 0 to 1; 1 with no failures recorded
 */
export function clearTimeShare(clears, fails, clearSeconds) {
    const failed = (fails || []).length;
    if (!failed) return 1;
    const all = clears || [];
    if (!all.length) return 0;
    const recent = clearsSinceFirstFailure(all, fails);
    const clearMs = Number(clearSeconds) > 0 ? Number(clearSeconds) * 1000 : 0;
    // With no clear time to weigh against, each failure is simply one more clear's time
    if (!clearMs) return (recent || all.length) / ((recent || all.length) + failed);
    const clearTime = (recent || all.length) * clearMs;
    const failedTime = fails.reduce((sum, run) => sum + (runDurationMs(run) ?? clearMs), 0);
    return clearTime / (clearTime + failedTime);
}

/**
 * The monsters a zone's definition spawns.
 * @param {Object} combatZoneInfo - An action's `combatZoneInfo`
 * @returns {Set<string>} Monster hrids
 */
function monstersInZone(combatZoneInfo) {
    const found = new Set();
    const addAll = (rows) => {
        for (const row of Array.isArray(rows) ? rows : []) {
            if (row?.combatMonsterHrid) found.add(row.combatMonsterHrid);
        }
    };
    const fight = combatZoneInfo?.fightInfo;
    addAll(fight?.randomSpawnInfo?.spawns);
    addAll(fight?.bossSpawns);
    const dungeon = combatZoneInfo?.dungeonInfo;
    for (const roster of Object.values(dungeon?.fixedSpawnsMap || {})) addAll(roster);
    for (const table of Object.values(dungeon?.randomSpawnInfoMap || {})) addAll(table?.spawns);
    return found;
}

/**
 * The one tier a character has ever cleared a dungeon at, when the Bestiary proves it.
 *
 * A clear kills the final wave's boss, so a boss found nowhere else in the game
 * records the tier of every clear in its `tierData`. With credits at exactly one
 * tier, every clear was at that tier, and a run recorded with no tier is known
 * after all. Two tiers prove nothing about any one run, so there is no answer.
 * `tierData` keys are the monster's tier, which is the dungeon's plus the spawn
 * row's own, so the row's is taken back off.
 *
 * Read fresh and never stored: with the Bestiary not loaded this simply does not
 * apply, and a qualifying boss whose `tierData` cannot be read refuses the answer.
 * The caller still has to check the reading is newer than the runs it would cover.
 *
 * @param {Object} input
 * @param {string} input.actionHrid - The dungeon
 * @param {Array<{monsterHrid: string, tierData?: string|Object}>|null} input.monsters - `monsters_updated.monsters`
 * @param {Object} [input.actionDetailMap] - The game's actions; read from the game data when omitted
 * @returns {number|null} The dungeon tier, or null when nothing proves one
 */
export function provenDungeonTier({ actionHrid, monsters, actionDetailMap = null }) {
    try {
        if (!Array.isArray(monsters)) return null;
        const actions = actionDetailMap || dataManager.getInitClientData?.()?.actionDetailMap;
        const dungeon = actions?.[actionHrid]?.combatZoneInfo?.dungeonInfo;
        const finalKey = String(dungeon?.maxWaves);
        const finalRoster = dungeon?.fixedSpawnsMap?.[finalKey];
        if (!Array.isArray(finalRoster) || !finalRoster.length) return null;

        // Anywhere else this monster can die, in this dungeon or any other zone
        const elsewhere = new Set();
        for (const [hrid, action] of Object.entries(actions)) {
            if (hrid === actionHrid) continue;
            for (const monster of monstersInZone(action?.combatZoneInfo)) elsewhere.add(monster);
        }
        const inside = {
            ...dungeon,
            fixedSpawnsMap: Object.fromEntries(
                Object.entries(dungeon.fixedSpawnsMap).filter(([wave]) => String(wave) !== finalKey)
            ),
        };
        for (const monster of monstersInZone({ dungeonInfo: inside })) elsewhere.add(monster);

        const countByHrid = new Map();
        for (const entry of finalRoster) {
            countByHrid.set(entry?.combatMonsterHrid, (countByHrid.get(entry?.combatMonsterHrid) || 0) + 1);
        }

        let proven = null;
        for (const entry of finalRoster) {
            const hrid = entry?.combatMonsterHrid;
            // Two of one monster in the roster could be two spawn tiers
            if (!hrid || elsewhere.has(hrid) || countByHrid.get(hrid) > 1) continue;
            const row = monsters.find((monster) => monster?.monsterHrid === hrid);
            if (!row?.tierData) return null;
            const tierData = typeof row.tierData === 'string' ? JSON.parse(row.tierData) : row.tierData;
            const tiers = Object.entries(tierData || {}).filter(([, count]) => Number(count) > 0);
            if (tiers.length !== 1) return null;
            const tier = Number(tiers[0][0]) - (Number(entry.difficultyTier) || 0);
            if (!Number.isInteger(tier) || tier < 0) return null;
            if (proven !== null && proven !== tier) return null;
            proven = tier;
        }
        return proven;
    } catch (error) {
        console.error('[BestiaryPlan] Reading a tier from the Bestiary failed:', error);
        return null;
    }
}

/**
 * A number setting, falling back to its schema default and then to a hard one.
 * @param {string} id
 * @param {number} hardDefault
 * @returns {number}
 */
function settingNumber(id, hardDefault) {
    try {
        const schemaDefault = Number(getSettingDefinition(id)?.default);
        const fallback = Number.isFinite(schemaDefault) ? schemaDefault : hardDefault;
        const value = Number(config.getSettingValue(id, fallback));
        return Number.isFinite(value) ? value : fallback;
    } catch (error) {
        console.error(`[BestiaryPlan] Reading the ${id} setting failed:`, error);
        return hardDefault;
    }
}

/**
 * What one fight in a zone draws, as far as a kill count is concerned.
 *
 * Two numbers come out of the spawn tables, and both are facts about the game
 * data rather than inferences from a simulated rate:
 *
 * - `slotsPerFight`, the independent monster slots one fight fills. For an
 *   ordinary zone that is `randomSpawnInfo.maxSpawnCount`. For a dungeon —
 *   whose "fight" in this planner is a whole clear — it is the waves that are
 *   *not* on `fixedSpawnsMap` times the widest random table's `maxSpawnCount`,
 *   because those are exactly the waves whose roster is drawn rather than
 *   written down.
 * - `fixedOnly`, the dungeon monsters that appear in a `fixedSpawnsMap` roster
 *   and in no random table. Those arrive the same number of times every clear,
 *   so their count is arithmetic and padding it pads for variance that is not
 *   there. A monster in *both* is not on this list: its count still moves.
 *
 * The planner keys zones as `<actionHrid>|T<tier>`, and the tier does not
 * change the tables, so the suffix is dropped.
 *
 * @param {string} zoneHrid - The planner's zone key
 * @returns {{slotsPerFight: number|null, fixedOnly: Set<string>}|null} null when
 *   the game data cannot answer
 */
function zoneSpawnShape(zoneHrid) {
    try {
        const actionHrid = String(zoneHrid || '').split('|')[0];
        const info = dataManager.getActionDetails?.(actionHrid)?.combatZoneInfo;
        if (!info) return null;
        if (!info.isDungeon) {
            const slots = Number(info.fightInfo?.randomSpawnInfo?.maxSpawnCount) || 0;
            return { slotsPerFight: slots > 0 ? slots : null, fixedOnly: new Set() };
        }

        const dungeon = info.dungeonInfo || {};
        const maxWaves = Number(dungeon.maxWaves) || 0;
        const fixedMap = dungeon.fixedSpawnsMap || {};
        const randomMap = dungeon.randomSpawnInfoMap || {};

        const randomMonsters = new Set();
        let widestTable = 0;
        for (const table of Object.values(randomMap)) {
            widestTable = Math.max(widestTable, Number(table?.maxSpawnCount) || 0);
            for (const spawn of table?.spawns || []) {
                if (spawn?.combatMonsterHrid) randomMonsters.add(spawn.combatMonsterHrid);
            }
        }

        const fixedOnly = new Set();
        let fixedWaves = 0;
        for (const [wave, roster] of Object.entries(fixedMap)) {
            const waveNum = Number(wave);
            if (waveNum >= 1 && waveNum <= maxWaves) fixedWaves += 1;
            for (const spawn of roster || []) {
                const hrid = spawn?.combatMonsterHrid;
                if (hrid && !randomMonsters.has(hrid)) fixedOnly.add(hrid);
            }
        }

        const randomWaves = Math.max(0, maxWaves - fixedWaves);
        const slots = randomWaves * widestTable;
        return { slotsPerFight: slots > 0 ? slots : null, fixedOnly };
    } catch (error) {
        console.error('[BestiaryPlan] Reading a zone spawn table failed:', error);
        return null;
    }
}

/**
 * Raise each segment's quoted fight count until the thresholds that segment
 * crosses are actually reached at the configured confidence.
 *
 * Both the plan's "Fights" column and its ▶ button read `segment.encounters`
 * (the button bakes the displayed number into its own dataset at render time),
 * so padding here is what both of them show and fill — there is no second
 * place to keep in step.
 *
 * A segment's credits per fight is its zone's credits/hour for that monster over
 * its fights/hour; a zone that never reported fights/hour cannot form the rate
 * and is left alone rather than guessed at. A partial segment crosses nothing,
 * so there is nothing to be confident about and it keeps its count.
 *
 * `fight-confidence.js`'s binomial-slot model needs *bodies*, not credits: it
 * treats a fight as `b` independent slots each holding one monster, and a
 * credit is not a monster — a T2 kill is one body worth three credits, not
 * three independent chances at one. So both sides of the threshold are
 * converted back to bodies here, at `zone.creditsPerKill` (the same `(tier +
 * 1) / partySize` {@link creditsPerKill} in `bestiary.js` struck the rate
 * with), before they reach `padFightCount`: `bodiesNeeded = creditsNeeded /
 * creditsPerKill`, and `bodiesPerFight = creditsPerFight / creditsPerKill`,
 * which is just the zone's raw kills per fight. A zone with no
 * `creditsPerKill` recorded (every existing caller, and every test that never
 * weights a kill) divides by 1 — the credit and the body are the same number
 * there, so this is silently the identity conversion.
 *
 * `bodiesNeeded` can come out fractional — crossing a threshold two credits
 * short of it, at three credits a kill, needs one more body, not two thirds of
 * one. `fightsForKillConfidence` and `padFightCount`'s deterministic branch
 * already `Math.ceil` the kill count for exactly this reason, so the rounding up
 * happens there; only the float residue is taken off here (2.2 credits at 0.2 a
 * kill divides to 11.000000000000014, which would round up to 12). It is counted
 * from the unrounded start (`fromExact`): from the whole number shown, a party of
 * five was told up to four fights too many.
 *
 * A dungeon's "fight" is a clear, which hands out many kills of a monster
 * rather than one or none, so the spawn shape goes along with the rate: how
 * many slots a clear draws, and which of its monsters are written into a fixed
 * wave instead of drawn. See {@link zoneSpawnShape} and `fight-confidence.js`.
 *
 * @param {Array<Object>} segments
 * @param {Map<string, Object>} zonesByHrid
 * @param {{confidencePercent: number, bufferPercent: number, isBossMonster: function(string): boolean,
 *   spawnShape: function(string): ({slotsPerFight: number|null, fixedOnly: Set<string>}|null)}} options
 */
function padSegmentFights(segments, zonesByHrid, options) {
    for (const segment of segments) {
        segment.encountersUnpadded = segment.encounters;
        segment.fightPadding = null;
        const zone = zonesByHrid.get(segment.zoneHrid);
        const perHour = Number(zone?.encountersPerHour) || 0;
        if (!zone || !(perHour > 0)) continue;
        if (segment.encounters === null || segment.encounters === undefined) continue;

        const crossings = segment.monsters.filter((m) => m.reached);
        if (!crossings.length) continue;

        // The rate a zone's monsters were struck at — (tier + 1) / partySize,
        // see `creditsPerKill` in bestiary.js. A zone that never recorded one
        // (every caller and test that predates the credits conversion) keeps
        // credits and bodies the same number. Spawn tiers make it per monster
        // where the zone knows them, since one zone holds several tiers.
        const perKillOf = (hrid) => Number(zone.creditsPerKillByMonster?.[hrid]) || Number(zone.creditsPerKill) || 1;
        const shape = options.spawnShape(segment.zoneHrid);
        // `killsNeeded` and `killsPerFight` are fight-confidence.js's names and
        // are left alone, but the values handed to them are bodies, converted
        // back out of the Bestiary credits the rest of the planner works in —
        // see the module doc above.
        const thresholds = crossings.map((m) => ({
            killsNeeded: (m.to - (m.fromExact ?? m.from)) / perKillOf(m.monsterHrid) - 1e-6,
            killsPerFight: (Number(zone.creditsPerHour?.[m.monsterHrid]) || 0) / perHour / perKillOf(m.monsterHrid),
            slotsPerFight: shape?.slotsPerFight ?? null,
            deterministic:
                Boolean(options.isBossMonster(m.monsterHrid)) || Boolean(shape?.fixedOnly?.has(m.monsterHrid)),
        }));
        const { fights, basis } = padFightCount({
            unpaddedFights: segment.encounters,
            thresholds,
            confidencePercent: options.confidencePercent,
            floorPercent: options.bufferPercent,
        });
        // Nothing bound: only round up to whole fights. A boss worth 3 credits
        // needs 3.33 clears for 10, and the plan's row and button round to the
        // nearest, so 3 would stop one short of the point it claims.
        if (basis === 'unpadded') {
            segment.encounters = Math.ceil(segment.encounters - 1e-6);
            continue;
        }
        segment.encounters = fights;
        segment.fightPadding = basis;
    }
}

/**
 * Plan a Bestiary route through `zones`, either for a time budget or to a
 * points target.
 *
 * With `targetPoints` the question turns around: the same greedy hop runs with
 * no clock on it and stops the moment the target is crossed, so the answer is
 * "how long, and where" rather than "how much". A safety cap on steps and hours
 * keeps a pathological input from looping; what it reached is still reported,
 * with `unreachable: true`.
 *
 * Among zones that would reach their next point at nearly the same time, the
 * hop otherwise has no opinion — it takes whichever sorts first. `tolerancePercent`
 * gives it one: any zone whose next point lands within that percent of the
 * soonest one's pace is treated as an equally good hop, and among those the
 * one with the higher `score` wins (ties within that broken by input order, so
 * the route never reshuffles on identical data). Zero — the default — is a
 * no-op: only the literal fastest zone qualifies, which is the old behavior
 * exactly.
 *
 * The hops are then measured against {@link bestSplit}, the best sharing-out of the whole budget. The split is the
 * plan when the hops earn less than it (or, for a target, arrive later) by more than `tolerancePercent`: the same
 * price in pace the player agreed to pay for a higher `score`. At a tolerance of 99 or more the hops always stand.
 *
 * @param {Object} input
 * @param {Array<{zoneHrid: string, name?: string, creditsPerHour: Object, creditsPerKill?: number,
 *   encountersPerHour?: number, isDungeon?: boolean, note?: string, paceLabel?: string, score?: number}>} input.zones -
 *   Candidate zones with their simulated Bestiary credits per hour by monster (and, when known, fights per
 *   hour, so a
 *   stay can be quoted in fights as well as time); earlier zones win ties. `score` is an optional relative
 *   ranking (0-100) used only to break near-ties on bestiary pace — see `tolerancePercent`. `creditsPerKill`
 *   is the `(tier + 1) / partySize` rate the zone's kills were struck at (see `creditsPerKill` in
 *   `bestiary.js`); the fight-count padding divides it back out before pricing thresholds, since a fight is
 *   random over bodies, not over fractional credits. Omitting it — every caller predating this — means
 *   credits and bodies were the same number for that zone.
 * @param {Object} input.counts - monsterHrid → credits so far (the Bestiary's own already-weighted figure)
 * @param {number} input.hours - The time budget, in hours mode
 * @param {number} [input.targetPoints] - Points wanted; when set, the plan runs to it instead of to a clock
 * @param {number} [input.tolerancePercent] - How much slower (in percent) a zone may be at reaching its next
 *   point and still be preferred over the fastest one, when its `score` is higher. 0 (default) reproduces the
 *   old pure-speed behavior.
 * @param {number} [input.minClearPercent] - A zone with a `clearRate` (fraction) below this percent is left out of
 *   the route and listed in `leftOut` with its reason. 0 (default) leaves nothing out; a zone with no `clearRate` is never left out.
 * @param {number} [input.confidencePercent] - How often a segment's quoted fight count should be enough to
 *   actually cross the thresholds it claims. Defaults to the `combatFightConfidence` setting; 0 turns the
 *   variance padding off and leaves only the flat floor.
 * @param {number} [input.bufferPercent] - The flat minimum padding, in percent, below which a quoted count
 *   never falls. Defaults to the `taskCombatGoBuffer` setting. Ignored for a stay whose every crossing is a
 *   boss, which needs no padding at all.
 * @param {function(string): boolean} [input.isBossMonster] - Whether a monster spawns on a fixed wave rather
 *   than out of the spawn table. Defaults to the game's own answer.
 * @param {function(string): ({slotsPerFight: number|null, fixedOnly: Set<string>}|null)} [input.spawnShape] -
 *   What one fight in a zone draws: how many monster slots, and which of its monsters are written into a
 *   fixed wave rather than drawn. Defaults to the game's own spawn tables — see {@link zoneSpawnShape}.
 * @returns {{
 *   mode: 'hours'|'points',
 *   hours: number,
 *   hoursUsed: number,
 *   targetPoints: number|null,
 *   unreachable: boolean,
 *   totalPoints: number,
 *   pointsByZone: Object,
 *   segments: Array<{zoneHrid: string, name: string, hours: number, encounters: number|null,
 *     encountersUnpadded: number|null, fightPadding: ('confidence'|'flat'|'deterministic'|null), points: number,
 *     partial: boolean, isDungeon: boolean, note: string|null, viaScore: boolean,
 *     monsters: Array<{monsterHrid: string, from: number, fromExact: number, count: number, to: number, reached: boolean, points: number}>}>,
 *   bestSingle: {zoneHrid: string, name: string, points: number, encounters: number|null, hours?: number|null}|null,
 *   leftOut: Array<{zoneHrid: string, name: string, reason: string}>,
 *   counts: Object,
 * }}
 */
export function planBestiaryRoute({
    zones = [],
    counts = {},
    hours = 24,
    targetPoints = null,
    tolerancePercent = 0,
    minClearPercent = 0,
    confidencePercent = null,
    bufferPercent = null,
    isBossMonster = null,
    spawnShape = null,
} = {}) {
    const targeting = Number(targetPoints) > 0;
    const target = targeting ? Number(targetPoints) : 0;
    const budget = targeting ? Infinity : Number(hours) > 0 ? Number(hours) : 0;
    const earning = (zones || []).filter(
        (zone) =>
            zone &&
            zone.zoneHrid &&
            zone.creditsPerHour &&
            Object.values(zone.creditsPerHour).some((rate) => Number(rate) > 0)
    );
    // A dungeon whose clear rate is known and below the minimum stays out of the route, and is
    // reported in `leftOut` so the plan can say so. An unknown rate (null) is not a low one: it stays in.
    const leftOut = [];
    const usable = earning.filter((zone) => {
        const reason = clearRateLeftOutReason(zone, minClearPercent);
        if (!reason) return true;
        leftOut.push({ zoneHrid: zone.zoneHrid, name: zone.name || zone.zoneHrid, reason });
        return false;
    });
    // The counts arriving here are Bestiary credits (see `bestiary.js`), which
    // are openly fractional — a party kill can be worth a third of a credit —
    // so no flooring happens here. `state` is the walk's own mutable copy;
    // `start` is the untouched snapshot the single-zone comparison is measured
    // from — it has to see the same starting point the route did, not the
    // state the route has since advanced. A negative or non-finite count still
    // clamps to 0, the same guard `countsByMonster` applies.
    const start = {};
    for (const [hrid, count] of Object.entries(counts || {})) {
        const raw = Number(count);
        start[hrid] = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    }

    // Fights for a stay, when the zone's fight rate is known — null otherwise,
    // so a table can say "—" rather than 0
    const fightsFor = (zone, hoursSpent) =>
        Number(zone.encountersPerHour) > 0 ? Number(zone.encountersPerHour) * hoursSpent : null;

    // A zone within this fraction of the soonest one's pace is treated as an
    // equally good hop; 0 means only the literal fastest ever qualifies, which
    // is the old, pure-speed behavior exactly.
    const toleranceFraction = Math.min(MAX_TOLERANCE_FRACTION, Math.max(0, Number(tolerancePercent) || 0) / 100);

    // The zones each monster is fought in: a hop changes the next point of those zones and no others
    const zonesWith = new Map();
    for (const zone of usable) {
        for (const hrid of Object.keys(zone.creditsPerHour)) {
            if (!zonesWith.has(hrid)) zonesWith.set(hrid, []);
            zonesWith.get(hrid).push(zone);
        }
    }

    /**
     * Walk one route: the stays asked for, then hops until the budget is spent or the target reached.
     * @param {Array<{zone: Object, hours: number}>} [stays]
     */
    const walk = (stays = []) => {
        const state = { ...start };
        const segments = [];
        const pointsByZone = {};
        let remaining = budget;
        let used = 0;
        let totalPoints = 0;
        let cappedOut = false;
        const arrived = () => targeting && totalPoints >= target;

        const record = (zone, hoursSpent, result, partial, viaScore = false) => {
            const last = segments[segments.length - 1];
            if (last && last.zoneHrid === zone.zoneHrid && !last.partial) {
                last.hours += hoursSpent;
                const more = fightsFor(zone, hoursSpent);
                last.encounters = more === null ? last.encounters : (last.encounters || 0) + more;
                last.points += result.points;
                last.partial = partial;
                last.viaScore = last.viaScore || viaScore;
                // A monster already listed keeps its original starting count
                const seen = new Map(last.monsters.map((m) => [m.monsterHrid, m]));
                for (const m of result.monsters) {
                    const prev = seen.get(m.monsterHrid);
                    if (prev) {
                        prev.count = m.count;
                        prev.to = m.reached || !prev.reached ? m.to : prev.to;
                        prev.reached = prev.reached || m.reached;
                        prev.points += m.points;
                    } else {
                        last.monsters.push({ ...m });
                    }
                }
                last.monsters.sort((a, b) => {
                    if (a.reached !== b.reached) return a.reached ? -1 : 1;
                    if (a.reached) return b.points - a.points;
                    return a.to - a.count - (b.to - b.count);
                });
            } else {
                segments.push({
                    zoneHrid: zone.zoneHrid,
                    name: zone.name || zone.zoneHrid,
                    hours: hoursSpent,
                    encounters: fightsFor(zone, hoursSpent),
                    points: result.points,
                    partial,
                    isDungeon: Boolean(zone.isDungeon),
                    note: zone.note || null,
                    paceLabel: zone.paceLabel || null,
                    paceWarn: Boolean(zone.paceWarn),
                    viaScore,
                    monsters: result.monsters.map((m) => ({ ...m })),
                });
            }
            pointsByZone[zone.zoneHrid] = (pointsByZone[zone.zoneHrid] || 0) + result.points;
            totalPoints += result.points;
        };

        for (const { zone, hours: stay } of stays) {
            // Crossing by crossing, so each count lands on its threshold exactly
            const slack = stay * 1e-9;
            for (let left = stay; left > slack && !arrived();) {
                const next = soonestPoint(zone.creditsPerHour, state);
                const crosses = next.hours <= left + slack;
                const spent = crosses ? next.hours : left;
                record(
                    zone,
                    spent,
                    advance(zone.creditsPerHour, state, spent, crosses ? next.monsterHrid : null),
                    false
                );
                remaining -= spent;
                used += spent;
                left -= spent;
            }
        }

        const nextOf = new Map(usable.map((zone) => [zone, soonestPoint(zone.creditsPerHour, state)]));
        for (let step = 0; step < MAX_STEPS && remaining > 1e-9 && usable.length && !arrived(); step += 1) {
            const candidates = [];
            for (const zone of usable) {
                const next = nextOf.get(zone);
                if (Number.isFinite(next.hours)) candidates.push({ zone, next });
            }
            if (!candidates.length) break;

            const bestHours = candidates.reduce((min, c) => Math.min(min, c.next.hours), Infinity);
            // hours <= bestHours / (1 - tolerance) is the same test as "this zone's
            // rate is within tolerance% of the best rate", stated in hours instead
            // of in points/hour so it stays exact at the tolerance boundary
            const window = toleranceFraction > 0 ? bestHours / (1 - toleranceFraction) : bestHours;

            let pick = null;
            let pickNext = null;
            let pickScore = -Infinity;
            for (const { zone, next } of candidates) {
                if (next.hours > window + 1e-9) continue;
                const score = Number.isFinite(zone.score) ? zone.score : 0;
                if (score > pickScore) {
                    pick = zone;
                    pickNext = next;
                    pickScore = score;
                }
            }
            if (!pick) break;
            // The route took a slower option than the fastest available because
            // its score won the tie-break — worth telling the player about
            const viaScore = pickNext.hours > bestHours + 1e-9;

            // No clock in points mode, so patience is the only stopping rule left
            if (used + pickNext.hours > MAX_PLAN_HOURS) {
                cappedOut = true;
                break;
            }

            if (pickNext.hours <= remaining) {
                const result = advance(pick.creditsPerHour, state, pickNext.hours, pickNext.monsterHrid);
                record(pick, pickNext.hours, result, false, viaScore);
                remaining -= pickNext.hours;
                used += pickNext.hours;
            } else {
                // The budget runs out before the next point: fight here for what
                // is left and show how far each monster got
                const result = advance(pick.creditsPerHour, state, remaining, null);
                record(pick, remaining, result, true, viaScore);
                used += remaining;
                remaining = 0;
            }
            const moved = new Set(Object.keys(pick.creditsPerHour).flatMap((hrid) => zonesWith.get(hrid)));
            for (const zone of moved) nextOf.set(zone, soonestPoint(zone.creditsPerHour, state));
        }

        return { state, segments, pointsByZone, used, totalPoints, cappedOut };
    };

    let route = walk();
    if (toleranceFraction < MAX_TOLERANCE_FRACTION && usable.length > 1 && (targeting || budget > 0)) {
        const missed = targeting && route.totalPoints < target;
        // The hair on top lets in a split that uses the budget to the minute but sums to a rounding error over it
        const stays = targeting
            ? bestSplit(usable, start, missed ? MAX_PLAN_HOURS : route.used, target)
            : bestSplit(usable, start, budget * (1 + 1e-12));
        const split = stays && walk(stays);
        const kept = 1 - toleranceFraction;
        const better =
            split &&
            (targeting
                ? split.totalPoints >= target && (missed || split.used < route.used * kept * (1 - 1e-9))
                : split.totalPoints * kept > route.totalPoints * (1 + 1e-9));
        if (better) route = split;
    }
    const { state, segments, pointsByZone, used, totalPoints, cappedOut } = route;

    let bestSingle = null;
    if (targeting) {
        // The comparison a points target wants is time, not points: which one
        // zone, held the whole way, gets there soonest
        for (const zone of usable) {
            const toTarget = singleZoneHoursToTarget(zone.creditsPerHour, start, target);
            // A zone that never gets there only stands in until one that does
            const better =
                !bestSingle || (toTarget !== null && (bestSingle.hours === null || toTarget < bestSingle.hours));
            if (!better) continue;
            bestSingle = {
                zoneHrid: zone.zoneHrid,
                name: zone.name || zone.zoneHrid,
                points: toTarget === null ? 0 : target,
                encounters: toTarget === null ? null : fightsFor(zone, toTarget),
                hours: toTarget,
                ...(zone.paceLabel ? { paceLabel: zone.paceLabel, paceWarn: Boolean(zone.paceWarn) } : {}),
            };
        }
    } else {
        for (const zone of usable) {
            const points = singleZonePoints(zone.creditsPerHour, start, budget);
            if (!bestSingle || points > bestSingle.points) {
                bestSingle = {
                    zoneHrid: zone.zoneHrid,
                    name: zone.name || zone.zoneHrid,
                    points,
                    encounters: fightsFor(zone, budget),
                    ...(zone.paceLabel ? { paceLabel: zone.paceLabel, paceWarn: Boolean(zone.paceWarn) } : {}),
                };
            }
        }
    }

    // Fight counts are quoted last, once each segment's crossings are final:
    // a segment that was merged across several steps has to be padded for the
    // whole stay, not for whichever step happened to end it.
    padSegmentFights(segments, new Map(usable.map((zone) => [zone.zoneHrid, zone])), {
        confidencePercent: Number.isFinite(confidencePercent)
            ? Number(confidencePercent)
            : settingNumber('combatFightConfidence', 90),
        bufferPercent: Number.isFinite(bufferPercent) ? Number(bufferPercent) : settingNumber('taskCombatGoBuffer', 5),
        // A data manager that cannot answer — game data that has not loaded,
        // or a partial test double — means "not a boss". Padding a boss that
        // did not need it costs a slightly long queue; skipping the padding on
        // a monster that did need it is the stranding this exists to stop.
        isBossMonster:
            typeof isBossMonster === 'function'
                ? isBossMonster
                : (hrid) =>
                      typeof dataManager.isBossMonster === 'function'
                          ? Boolean(dataManager.isBossMonster(hrid))
                          : false,
        // Game data that has not loaded means "shape unknown", which
        // `fight-confidence.js` reads as the conservative slot count rather
        // than as "no variance" — the same bias as the boss test above.
        spawnShape: typeof spawnShape === 'function' ? spawnShape : zoneSpawnShape,
    });

    return {
        mode: targeting ? 'points' : 'hours',
        hours: targeting ? used : budget,
        hoursUsed: used,
        targetPoints: targeting ? target : null,
        unreachable: targeting && totalPoints < target,
        cappedOut,
        totalPoints,
        pointsByZone,
        segments,
        bestSingle,
        leftOut,
        counts: state,
    };
}

/** A route slower than this many times the best single zone's time earns a note (points and total modes) */
export const ROUTE_SLOWER_RATIO = 1.25;

/** A route that earns less than this share of the best single zone's points earns a note (hours mode) */
export const ROUTE_FEWER_RATIO = 0.8;

/**
 * Whether the route is much worse than just staying in the best single zone, and how.
 *
 * The route picks each hop by pace within the tolerance and never looks at the total, so a high Tolerance (or a
 * short-sighted hop at a low one) can leave it far behind one zone held the whole way. The plan already carries
 * that zone as `bestSingle`; this only judges the two figures.
 *
 * - `never`: points or total mode, the route runs dry (or hits the planner's patience limit) and a single zone
 *   gets there
 * - `slower`: points or total mode, the route takes more than {@link ROUTE_SLOWER_RATIO} times as long
 * - `fewer`: hours mode, the route earns under {@link ROUTE_FEWER_RATIO} of what the single zone does
 * @param {ReturnType<typeof planBestiaryRoute>|null} plan
 * @returns {{kind: 'never'|'slower'|'fewer', zoneHrid: string, name: string, singleHours: number|null,
 *   routeHours: number, singlePoints: number, routePoints: number}|null} Null when the route is fine, or no single
 *   zone reaches the goal (the footer already says so)
 */
export function routeVersusSingle(plan) {
    const single = plan?.bestSingle;
    if (!single) return null;
    const base = {
        zoneHrid: single.zoneHrid,
        name: single.name,
        singleHours: Number.isFinite(single.hours) ? single.hours : null,
        routeHours: plan.hoursUsed,
        singlePoints: single.points,
        routePoints: plan.totalPoints,
    };
    if (plan.mode === 'points') {
        if (!Number.isFinite(single.hours)) return null;
        if (plan.unreachable || plan.cappedOut) return { kind: 'never', ...base };
        if (plan.hoursUsed > ROUTE_SLOWER_RATIO * single.hours) return { kind: 'slower', ...base };
        return null;
    }
    if (single.points > 0 && plan.totalPoints < ROUTE_FEWER_RATIO * single.points) return { kind: 'fewer', ...base };
    return null;
}

/**
 * Why a zone is left out of the route for its clear rate, or null when it stays in.
 * Only a zone with a known `clearRate` (a fraction, 0-1) can be left out; exactly the minimum stays.
 * @param {{clearRate?: number|null, clearRateSource?: string|null}} zone
 * @param {number} minClearPercent - The minimum clear rate in percent; 0 or less turns the rule off
 * @returns {string|null}
 */
export function clearRateLeftOutReason(zone, minClearPercent) {
    // Never clearing leaves a zone out whatever the minimum is
    if (zone?.neverClears) return 'never clears';
    const minimum = Number(minClearPercent);
    const rate = zone?.clearRate;
    if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) return null;
    if (!(minimum > 0)) return null;
    const percent = Number(rate) * 100;
    if (percent >= minimum - 1e-9) return null;
    // Whole percent unless rounding would make the rate look like it met the minimum
    const whole = Math.round(percent);
    const shown = whole >= minimum ? (Math.floor(percent * 10) / 10).toFixed(1) : String(whole);
    const source = zone.clearRateSource ? ` (${zone.clearRateSource})` : '';
    return `clears ${shown}%${source} < ${minimum}% minimum`;
}

/**
 * A plan's time: `h:mm` under a day, `Nd h:mm` from a day up, so a long route reads in days.
 * @param {number} hours
 * @param {Object} [options]
 * @param {boolean} [options.unit] - Name the unit after a bare `h:mm` ("5:30 h"); days name themselves
 * @returns {string}
 */
export function formatPlanHours(hours, { unit = false } = {}) {
    const totalMinutes = Math.max(0, Math.round((Number(hours) || 0) * 60));
    const totalHours = Math.floor(totalMinutes / 60);
    const clock = `${totalHours % 24}:${String(totalMinutes % 60).padStart(2, '0')}`;
    if (totalHours >= 24) return `${Math.floor(totalHours / 24)}d ${clock}`;
    return unit ? `${clock} h` : clock;
}

/**
 * A plan as plain text, for the clipboard.
 * @param {ReturnType<typeof planBestiaryRoute>} plan
 * @param {Object} [options]
 * @param {Function} [options.monsterName] - monsterHrid → display name
 * @returns {string}
 */
export function formatPlanText(plan, { monsterName = (hrid) => hrid, totals = null } = {}) {
    if (!plan) return '';
    const points = plan.mode === 'points';
    // A total-points plan is a points plan for the gap; with `totals` it is described in totals
    // ("1001 total (+107, 1000 wanted)") so copied text names the goal that was actually set.
    const goal = totals ? `${totals.wanted} total` : `${plan.targetPoints} points`;
    const amount = totals
        ? `${totals.currentTotal + plan.totalPoints} total (+${plan.totalPoints}, ${totals.wanted} wanted)`
        : `${plan.totalPoints} points`;
    const lines = [
        points
            ? `Bestiary plan — ${amount} in ${formatPlanHours(plan.hoursUsed, { unit: true })}` +
              (plan.unreachable ? ` (${goal} not reachable)` : '')
            : `Bestiary plan — ${formatPlanHours(plan.hours, { unit: true })}, ${plan.totalPoints} points`,
    ];
    const labeled = (name, paceLabel) => (paceLabel ? `${name} [${paceLabel}]` : name);
    plan.segments.forEach((segment, index) => {
        const crossings = segment.monsters
            .filter((m) => m.reached)
            .map((m) => `${monsterName(m.monsterHrid)} ${m.from}→${m.to}`)
            .join(', ');
        const partial = segment.partial
            ? segment.monsters
                  .filter((m) => !m.reached)
                  .slice(0, 3)
                  .map((m) => `${monsterName(m.monsterHrid)} ${Math.floor(m.count)}/${m.to}`)
                  .join(', ')
            : '';
        const detail = [crossings, partial ? `(partial: ${partial})` : ''].filter(Boolean).join(' ');
        const fights =
            segment.encounters === null || segment.encounters === undefined
                ? ''
                : ` (≈${Math.round(segment.encounters)} ${segment.isDungeon ? 'clears' : 'fights'})`;
        lines.push(
            `${index + 1}. ${labeled(segment.name, segment.paceLabel)} — ${formatPlanHours(segment.hours)}${fights} — +${segment.points}` +
                (detail ? ` — ${detail}` : '')
        );
    });
    if (plan.bestSingle && points) {
        lines.push(
            plan.bestSingle.hours === null || plan.bestSingle.hours === undefined
                ? `Best single zone: none reaches ${goal}`
                : `Best single zone: ${labeled(plan.bestSingle.name, plan.bestSingle.paceLabel)} — reaches ${totals ? goal : plan.targetPoints} in ` +
                      formatPlanHours(plan.bestSingle.hours, { unit: true })
        );
    } else if (plan.bestSingle) {
        lines.push(
            `Best single zone: ${labeled(plan.bestSingle.name, plan.bestSingle.paceLabel)} — ${plan.bestSingle.points} points`
        );
    }
    for (const left of plan.leftOut || []) lines.push(`Left out: ${left.name} — ${left.reason}`);
    return lines.join('\n');
}

/**
 * Split a plan zone's `zoneHrid` back into the real combat action HRID and
 * the difficulty tier it was planned at.
 *
 * The planner works on one entry per zone+tier — two tiers of the same zone
 * are different rows with different kill rates — so callers that build its
 * `zones` input (`combat-sim-ui.js`'s `_buildBestiaryPlanZones`) key each one
 * as `` `${realZoneHrid}|T${tier}` ``, which `planBestiaryRoute` then carries
 * through untouched onto every `segments[].zoneHrid`. Anything that needs the
 * real action HRID back — opening the zone a plan step means, say — reads it
 * from here rather than assuming the key has no structure of its own.
 *
 * @param {string} zoneKey - A plan zone or segment's `zoneHrid`
 * @returns {{zoneHrid: string, tier: number}|null} Null if `zoneKey` is not
 *   in the `<zoneHrid>|T<tier>` shape (e.g. a caller that built its own plan
 *   input without this convention)
 */
export function parseBestiaryZoneKey(zoneKey) {
    if (typeof zoneKey !== 'string') return null;
    const idx = zoneKey.lastIndexOf('|T');
    if (idx === -1) return null;
    const zoneHrid = zoneKey.slice(0, idx);
    const tier = Number(zoneKey.slice(idx + 2));
    if (!zoneHrid || !Number.isInteger(tier) || tier < 0) return null;
    return { zoneHrid, tier };
}
