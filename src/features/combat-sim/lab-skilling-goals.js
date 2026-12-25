/**
 * Skilling goals: the Lab Sim Skilling tab's room-level search, goal planner and
 * combined-upgrade check.
 *
 * The Skilling tab's Analyze Upgrades pass measures every candidate alone, at one
 * room level, and reports the clear rate it would move. Three questions that
 * cannot be answered from that table live here:
 *
 * - how many room levels deeper (and which floor) an upgrade lets the character
 *   clear at a chosen clear-rate bar,
 * - what is the cheapest set of upgrades that reaches a goal, and
 * - what do several upgrades do when they are worn together.
 *
 * Everything is measured on the same quantity the table's baseline row is: the
 * average clear rate over the rooms being run (every skilling room for All
 * Skills, one room for a single skill), by re-running the same skilling model
 * with the upgrades applied to the player setup together. Nothing is additive.
 *
 * The model is DOM-free and takes its simulation as `evaluate(setup, roomLevel)`
 * so the searches can be driven by a stand-in in tests.
 */

import { labyrinthFloorClearLevel, labyrinthFloorForLevel } from '../combat/labyrinth-formulas.js';
import { shortFigure, isLargeFigure } from './lab-exact-figures.js';
import {
    applyCandidateToDTO,
    applyToEquipment,
    calculateUpgradeCost,
    explainUpgradeCost,
    priceMergedAcquisition,
} from './upgrade-advisor.js';
import { GAME_COLORS } from '../../utils/game-look.js';

/** Lowest skilling room level the search will probe. */
export const SKILLING_ROOM_LEVEL_MIN = 1;
/** Highest: the Room Level box's own maximum. */
export const SKILLING_ROOM_LEVEL_MAX = 1300;
/**
 * Priced candidates (gear, shrines) the planner weighs per step. Rows paid in
 * tokens or by a community buff are not priced in gold, so they are not
 * competing for these places and are always weighed.
 */
export const PLAN_CANDIDATE_CAP = 12;
/** A clear-rate gain smaller than this is a tie, not an improvement. */
const GAIN_EPSILON = 1e-9;
/** Rounding slack when asking whether a rate has reached its bar. */
const RATE_EPSILON = 1e-12;

// ─── Setups ──────────────────────────────────────────────────────────────────

/**
 * The player as the skilling model reads it: the editor's DTO plus the per-skill
 * equipment kits. Both are plain data, copied by value whenever a candidate is
 * applied so the setup a panel is showing is never the one being experimented on.
 *
 * @typedef {Object} SkillingSetup
 * @property {Object} dto - The editor's player
 * @property {Object} skillEquipmentMap - Per-skill equipment overrides
 */

/**
 * The same setup with one candidate applied.
 *
 * Mirrors how `runSkillingUpgradeAnalysis` and the community pass apply a row,
 * so a candidate means the same thing here as in the table it came from. The
 * four kinds are written to four different places — token levels and community
 * buff levels onto the DTO, shrine levels through the advisor's own writer, and
 * equipment into whichever kits wear the piece — and a combination is just
 * these applied one after another.
 *
 * @param {SkillingSetup} setup - Not modified
 * @param {Object} candidate - A candidate from the Skilling analysis
 * @param {string|null} [targetSkill] - The skill being analyzed, when only one
 * @returns {SkillingSetup} A new setup
 */
export function applySkillingCandidate(setup, candidate, targetSkill = null) {
    // One physical item that serves several rooms is applied as the pieces it
    // was merged from, one after another, each into the kits it belongs to
    if (Array.isArray(candidate.members)) {
        return candidate.members.reduce((acc, member) => applySkillingCandidate(acc, member, targetSkill), setup);
    }

    let dto = JSON.parse(JSON.stringify(setup.dto));
    const skillEquipmentMap = JSON.parse(JSON.stringify(setup.skillEquipmentMap || {}));

    if (candidate.type === 'labyrinth_buff') {
        dto.tokenUpgrades = { ...(dto.tokenUpgrades || {}) };
        dto.tokenUpgrades[candidate.editorKey] = (candidate.currentLevel || 0) + 1;
    } else if (candidate.type === 'community_buff') {
        dto.communityBuffLevels = { ...(dto.communityBuffLevels || {}) };
        dto.communityBuffLevels[candidate.buffKey] = candidate.upgradeLevel;
    } else if (candidate.type === 'guild_shrine') {
        dto = applyCandidateToDTO(dto, candidate);
    } else {
        const payload = { hrid: candidate.upgradeHrid, enhancementLevel: candidate.upgradeLevel };
        applyToEquipment(candidate, payload, dto, skillEquipmentMap, targetSkill);
    }
    return { dto, skillEquipmentMap };
}

// ─── Rooms and rates ─────────────────────────────────────────────────────────

/**
 * The rooms a run covers. A single skill is just that skill; All Skills is every
 * skilling room, narrowed by Use Skip Levels to the ones that have a skip level
 * set — the same rooms Calculate runs.
 *
 * @param {Object} params
 * @param {number|Object} params.roomLevel - What Calculate is given: one level, or a per-skill map
 * @param {string|null} params.targetSkill - The Skill dropdown, null for All Skills
 * @param {string[]} params.allSkills - Every skilling skill hrid
 * @returns {string[]} Skill hrids
 */
export function includedSkills({ roomLevel, targetSkill, allSkills }) {
    const base = targetSkill ? [targetSkill] : [...allSkills];
    if (roomLevel && typeof roomLevel === 'object') {
        return base.filter((skill) => Number(roomLevel[skill]) > 0);
    }
    return base;
}

/**
 * A room-level map putting the given skills at one level and skipping the rest.
 *
 * A skipped skill costs nothing to evaluate, so a single-skill search does not
 * pay for the other nine rooms.
 *
 * @param {number} level - Room level
 * @param {string[]} skills - Skills that run a room
 * @param {string[]} allSkills - Every skilling skill hrid
 * @returns {Object} skill hrid → level (0 = skipped)
 */
export function uniformRoomLevels(level, skills, allSkills) {
    const run = new Set(skills);
    const map = {};
    for (const skill of allSkills) map[skill] = run.has(skill) ? level : 0;
    return map;
}

/**
 * Average the per-skill results the way the table's baseline row does.
 *
 * @param {Array<Object>} results - From `computeSkillingClearRatesFromEditor`
 * @param {string|null} [targetSkill] - Restrict to one skill
 * @returns {{clearRate: number, xpPerRoom: number, count: number, perSkill: Array<Object>}}
 */
export function averageSkillingResults(results, targetSkill = null) {
    const active = (Array.isArray(results) ? results : []).filter(
        (r) => r && !r.skipped && (!targetSkill || r.skillHrid === targetSkill)
    );
    if (!active.length) return { clearRate: 0, xpPerRoom: 0, count: 0, perSkill: [] };
    return {
        // Each room's own figure, so a caller can say which rooms an upgrade moved
        perSkill: active.map((r) => ({
            skillHrid: r.skillHrid,
            skillName: r.skillName,
            roomLevel: r.roomLevel,
            clearChance: r.clearChance || 0,
        })),
        clearRate: active.reduce((sum, r) => sum + (r.clearChance || 0), 0) / active.length,
        xpPerRoom: active.reduce((sum, r) => sum + (r.xpPerRoom || 0), 0) / active.length,
        count: active.length,
    };
}

/**
 * An evaluator over the real skilling model.
 *
 * @param {Object} params
 * @param {function(number|Object, Object, string[], Object, Object): Array<Object>} params.computeRates -
 *   `computeSkillingClearRatesFromEditor`
 * @param {Object} params.gameData - From `buildGameDataPayload`
 * @param {string[]} params.crateHrids - Selected crates
 * @param {string|null} [params.targetSkill]
 * @returns {function(SkillingSetup, number|Object): {clearRate: number, xpPerRoom: number, count: number}}
 */
export function createSkillingEvaluator({ computeRates, gameData, crateHrids, targetSkill = null }) {
    return (setup, roomLevel) =>
        averageSkillingResults(
            computeRates(roomLevel, setup.dto, crateHrids, gameData, setup.skillEquipmentMap),
            targetSkill
        );
}

// ─── Room-level search ───────────────────────────────────────────────────────

const defaultYield = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The highest room level whose average clear rate still meets the bar.
 *
 * A binary search, which is sound because the skilling model is monotone in room
 * level: a deeper room raises the progress to make and lowers the success
 * chance, so the clear rate never rises with level. The result has the shape
 * `findMaxLabyrinthLevel` returns, so the combat side's measurement pass can
 * drive it unchanged.
 *
 * @param {Object} params
 * @param {function(number): number} params.clearRateAt - Average clear rate (0-1) at a room level
 * @param {number} params.threshold - Clear-rate bar (0-1)
 * @param {number} [params.minLevel] - Lowest level probed
 * @param {number} [params.maxLevel] - Highest level probed
 * @param {Function} [params.abortSignal] - Polled before every probe
 * @param {function(): Promise<void>} [params.yieldFn] - Awaited between probes so the page can paint
 * @returns {Promise<{maxLevel: number, clearRate: number, steps: number, threshold: number,
 *   cleared: boolean, atCeiling: boolean, aborted: boolean}>} `maxLevel` is 0 when nothing met the bar
 */
export async function findMaxSkillingRoomLevel(params) {
    const {
        clearRateAt,
        threshold,
        minLevel = SKILLING_ROOM_LEVEL_MIN,
        maxLevel = SKILLING_ROOM_LEVEL_MAX,
        abortSignal = null,
        yieldFn = defaultYield,
    } = params;

    let low = Math.max(SKILLING_ROOM_LEVEL_MIN, Math.floor(minLevel));
    let high = Math.max(low, Math.floor(maxLevel));
    const ceiling = high;
    let bestLevel = 0;
    let bestRate = 0;
    let steps = 0;
    let aborted = false;

    while (low <= high) {
        if (abortSignal?.()) {
            aborted = true;
            break;
        }
        await yieldFn();
        const mid = Math.floor((low + high) / 2);
        steps++;
        const rate = clearRateAt(mid);
        if (rate >= threshold - RATE_EPSILON) {
            bestLevel = mid;
            bestRate = rate;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }

    return {
        maxLevel: bestLevel,
        clearRate: bestRate,
        steps,
        threshold,
        cleared: bestLevel > 0,
        atCeiling: bestLevel === ceiling,
        aborted,
    };
}

/**
 * The rows worth a room-level search: those that raised the clear rate. A row
 * ranked on experience (the Experience token, the Scholar shrine when it moves
 * nothing else) never changes whether a room is cleared.
 *
 * @param {Array<Object>} results - Skilling analysis rows
 * @param {number} size - How many to keep
 * @returns {Array<Object>} Best first
 */
export function shortlistSkillingForRoomLevels(results, size) {
    const keep = Math.max(0, Math.floor(Number(size) || 0));
    return (Array.isArray(results) ? results : [])
        .filter((r) => r && r.metricType !== 'xpPerRoom' && (r.clearRateDelta || 0) > GAIN_EPSILON)
        .sort((a, b) => (b.clearRateDelta || 0) - (a.clearRateDelta || 0))
        .slice(0, keep);
}

/**
 * A room-level search over one setup, for the rooms being run.
 *
 * Every probe is a uniform room level for those rooms. With Use Skip Levels on,
 * the skip levels choose *which* skills run a room (those with a threshold set)
 * but not the level: a floor is a room level, and skills sitting at different
 * skip-derived levels have no single one to report.
 *
 * @param {Object} params
 * @param {function(SkillingSetup, number|Object): {clearRate: number}} params.evaluate
 * @param {string[]} params.skills - Skills that run a room (see `includedSkills`)
 * @param {string[]} params.allSkills - Every skilling skill hrid
 * @param {number} params.threshold - Clear-rate bar (0-1)
 * @param {Function} [params.abortSignal]
 * @param {function(): Promise<void>} [params.yieldFn]
 * @returns {function(SkillingSetup): Promise<Object>} A `findMaxSkillingRoomLevel` result for a setup
 */
export function createSetupLevelSearch({ evaluate, skills, allSkills, threshold, abortSignal = null, yieldFn }) {
    return (setup) =>
        findMaxSkillingRoomLevel({
            clearRateAt: (level) => evaluate(setup, uniformRoomLevels(level, skills, allSkills)).clearRate,
            threshold,
            abortSignal,
            yieldFn,
        });
}

/**
 * The `measure` callback `measureRoomLevelGains` wants, over the skilling model.
 *
 * @param {Object} params - `createSetupLevelSearch`'s, plus `baseSetup` and `targetSkill`
 * @param {SkillingSetup} params.baseSetup - The unmodified player
 * @param {string|null} [params.targetSkill]
 * @returns {function(Object|null): Promise<Object>} Search for a row's candidate, or for the baseline on null
 */
export function createRowLevelMeasure({ baseSetup, targetSkill = null, ...search }) {
    const searchSetup = createSetupLevelSearch(search);
    const measure = (row) =>
        searchSetup(row ? applySkillingCandidate(baseSetup, row.candidate, targetSkill) : baseSetup);

    // Which rows deserve a search. By the table's own deltas, unless every one of
    // them is 0: the table was run at a level the character already clears
    // outright (or an upgrade only matters past it), and a shortlist drawn from
    // that is empty while the search would have found levels. Then each row is
    // judged where the baseline stops clearing: one level above the deepest one
    // that clears, which is where an upgrade can show. One simulation per row,
    // reported on the summary as `frontierSims`.
    measure.select = async (rows, size, summary = {}) => {
        const eligible = (Array.isArray(rows) ? rows : []).filter((r) => r?.candidate && r.metricType !== 'xpPerRoom');
        if (eligible.some((r) => (r.clearRateDelta || 0) > GAIN_EPSILON)) {
            return shortlistSkillingForRoomLevels(rows, size);
        }
        const level = Math.min(SKILLING_ROOM_LEVEL_MAX, Math.max(1, Math.floor(summary.baselineLevel || 0) + 1));
        const at = (setup) =>
            search.evaluate(setup, uniformRoomLevels(level, search.skills, search.allSkills)).clearRate;
        const base = at(baseSetup);
        const gains = [];
        let sims = 1;
        for (const row of eligible) {
            if (search.abortSignal?.()) break;
            await (search.yieldFn || defaultYield)();
            sims++;
            gains.push({ row, gain: at(applySkillingCandidate(baseSetup, row.candidate, targetSkill)) - base });
        }
        summary.frontierLevel = level;
        summary.frontierSims = sims;
        return gains
            .filter((g) => g.gain > GAIN_EPSILON)
            .sort((a, b) => b.gain - a.gain)
            .slice(0, Math.max(0, Math.floor(Number(size) || 0)))
            .map((g) => g.row);
    };
    return measure;
}

// ─── One row per physical item ───────────────────────────────────────────────

/**
 * A skilling piece's stats are read per room: `<skill>Speed`/`<skill>Efficiency`
 * apply only in that skill's room and `skillingSpeed`/`skillingEfficiency` in
 * all of them (`parseEquipmentEfficiencyBonuses`). So an item worn in a room of
 * a skill it has no stat for really does nothing there, and a cape with stats
 * for three skills really does help three rooms. The analysis generates its
 * pieces one skill at a time, which lists such an item once per skill with each
 * row counting only that room.
 *
 * This merges the rows that are the same purchase (the same slot, item and
 * target level) into one row applied to every kit it was generated for, and
 * measures it as a whole. The per-skill rows are removed: each is a part of the
 * merged gain, so leaving them in would rank every part as if it were the whole.
 *
 * Cost is that of the single acquisition, through the advisor's own cost helpers:
 * the piece is bought once and the distinct pieces the kits give up are credited
 * once each (a kept combat piece, as on the parts, earns nothing). When a part
 * enhances a copy already owned, that route competes and the cheaper one wins.
 * Without `gameData` the dearest part's cost stands in.
 *
 * @param {Object} params
 * @param {Object} params.analysisResult - `{ results }`, modified in place
 * @param {SkillingSetup} params.baseSetup
 * @param {function(SkillingSetup, number|Object): Object} params.evaluate
 * @param {number|Object} params.roomLevel - What the table was measured at
 * @param {string|null} [params.targetSkill]
 * @param {Object} [params.gameData] - From `buildGameDataPayload`, for pricing the single acquisition
 * @param {boolean} [params.isSelf=true] - Whether the analysed player is the live character. Anyone else's
 *   single acquisition is priced without the live character's held copies, as their parts were
 * @returns {number} How many merged rows were added
 */
export function mergeMultiSkillGearRows({
    analysisResult,
    baseSetup,
    evaluate,
    roomLevel,
    targetSkill = null,
    gameData = null,
    isSelf = true,
}) {
    const results = analysisResult?.results || [];
    const groups = new Map();
    for (const row of results) {
        const c = row.candidate;
        if (row.costType !== 'gold' || !c?.upgradeHrid || !c.slot) continue;
        if (c.type !== 'skilling_gear' && c.type !== 'enhancement' && c.type !== 'tier') continue;
        // Already one purchase: the analysis groups the parts before searching
        // their level, so a merged row is never a part of another
        if (Array.isArray(c.members)) continue;
        const key = `${c.slot}|${c.upgradeHrid}|${c.upgradeLevel}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }

    const baseline = evaluate(baseSetup, roomLevel);
    let added = 0;
    for (const members of groups.values()) {
        // Parts must be for different kits: two rows for the same skill are
        // alternatives, not halves of one purchase
        const identity = (r) => r.candidate.skillKey || `${r.candidate.currentHrid}+${r.candidate.currentLevel}`;
        if (new Set(members.map(identity)).size < 2) continue;

        const first = members[0].candidate;
        const skills = members.map((r) => r.candidate.skillKey).filter(Boolean);
        const sameStem = members.every((r) => r.candidate.currentHrid === first.currentHrid);
        const stem = String(first.description || '').replace(/ \([^)]*\)$/, '');
        const base = sameStem ? stem : stem.replace(/^.* \u2192 /, '');
        const scope =
            skills.length === members.length
                ? skills.map((k) => k.replace('/skills/', '')).join(', ')
                : `${members.length} kits`;
        const pricey = members.reduce((best, r) => ((r.cost ?? -Infinity) > (best.cost ?? -Infinity) ? r : best));
        const candidate = {
            ...first,
            description: `${base} (${scope})`,
            skillKey: undefined,
            skillKeys: skills,
            members: members.map((r) => r.candidate),
            merged: true,
        };
        const after = evaluate(applySkillingCandidate(baseSetup, candidate, targetSkill), roomLevel);
        const clearRateDelta = after.clearRate - baseline.clearRate;
        const { cost, costDetail } = gameData
            ? priceMergedAcquisition(members, gameData, {
                  isSelf,
                  price: (c, data) => calculateUpgradeCost(c, data, isSelf),
                  explain: (c, data) => explainUpgradeCost(c, data, isSelf),
              })
            : {
                  cost: members.some((r) => r.cost === null || r.cost === undefined) ? null : pricey.cost,
                  costDetail: pricey.costDetail ?? null,
              };
        const merged = {
            candidate,
            costType: 'gold',
            cost,
            costDetail,
            clearRate: after.clearRate,
            clearRateDelta,
            goldPerClearRate: clearRateDelta > GAIN_EPSILON && cost != null ? cost / (clearRateDelta * 100) : Infinity,
            metricType: 'clearRate',
            mergedFrom: members,
        };
        const at = results.indexOf(members[0]);
        for (const r of members) results.splice(results.indexOf(r), 1);
        results.splice(Math.min(at, results.length), 0, merged);
        added++;
    }
    return added;
}

/**
 * What an upgrade does to each room in scope.
 *
 * @param {Object} params
 * @param {SkillingSetup} params.baseSetup
 * @param {Object} params.candidate - A row's candidate (merged or not)
 * @param {function(SkillingSetup, number|Object): Object} params.evaluate - Must report `perSkill`
 * @param {number|Object} params.roomLevel
 * @param {string|null} [params.targetSkill]
 * @returns {Array<{skillHrid: string, skillName: string, roomLevel: number, before: number, after: number,
 *   delta: number, triesBefore: number, triesAfter: number, affected: boolean}>}
 */
export function skillBreakdown({ baseSetup, candidate, evaluate, roomLevel, targetSkill = null }) {
    const before = evaluate(baseSetup, roomLevel).perSkill || [];
    const after = evaluate(applySkillingCandidate(baseSetup, candidate, targetSkill), roomLevel).perSkill || [];
    const tries = (rate) => (rate > 0 ? 1 / rate : Infinity);
    return before.map((b) => {
        const a = after.find((x) => x.skillHrid === b.skillHrid) || b;
        return {
            skillHrid: b.skillHrid,
            skillName: b.skillName,
            roomLevel: b.roomLevel,
            before: b.clearChance,
            after: a.clearChance,
            delta: a.clearChance - b.clearChance,
            triesBefore: tries(b.clearChance),
            triesAfter: tries(a.clearChance),
            affected: Math.abs(a.clearChance - b.clearChance) > RATE_EPSILON,
        };
    });
}

// ─── Costs ───────────────────────────────────────────────────────────────────

/**
 * What a row costs, in the three currencies the table keeps apart.
 *
 * Gold is only what the row is priced in gold for (gear, and the credits half of
 * a shrine). Guild and labyrinth tokens are counted, never converted; a
 * community buff costs nothing to level, only cowbells per minute to keep up.
 * `gold` is null when the row has no price, which is not the same as free.
 *
 * @param {Object} row - Skilling analysis row
 * @returns {{gold: number|null, tokens: number, cowbells: number}}
 */
export function rowCost(row) {
    const type = row?.costType;
    if (type === 'token') return { gold: 0, tokens: row.tokenCost || 0, cowbells: 0 };
    if (type === 'community') {
        // A rate the game data could not supply is unpriced, not free: it must not win a cost comparison as zero
        const known = Number.isFinite(row.cowbellCost);
        return { gold: known ? 0 : null, tokens: 0, cowbells: known ? row.cowbellCost : 0 };
    }
    const gold = Number.isFinite(row?.cost) ? row.cost : null;
    return { gold, tokens: type === 'guild' ? row.tokenCost || 0 : 0, cowbells: 0 };
}

/**
 * Total several rows' costs. An unpriced row adds nothing to `gold` and is
 * counted in `unpriced`, so a total can say it is a lower bound.
 *
 * @param {Array<{gold: number|null, tokens: number, cowbells: number}>} costs
 * @returns {{gold: number, tokens: number, cowbells: number, unpriced: number}}
 */
export function sumCosts(costs) {
    const total = { gold: 0, tokens: 0, cowbells: 0, unpriced: 0 };
    for (const cost of costs) {
        if (cost.gold === null) total.unpriced++;
        else total.gold += cost.gold;
        total.tokens += cost.tokens || 0;
        total.cowbells += cost.cowbells || 0;
    }
    return total;
}

/**
 * What a priced row counts on getting for each piece it gives up, by item and level.
 * A credit held below what the pieces fetch (`credit`, the route's cap) is shared out in proportion.
 * @param {Object} row - Skilling analysis row
 * @returns {Map<string, number>} Item@level → gold credited
 */
function rowSales(row) {
    const out = new Map();
    if (rowCost(row).gold === null) return out;
    const credits = (row?.costDetail?.credits || []).filter((piece) => piece?.hrid && piece.price > 0);
    const full = credits.reduce((sum, piece) => sum + piece.price, 0);
    const credited = Number.isFinite(row?.costDetail?.credit) ? row.costDetail.credit : full;
    const share = full > 0 ? Math.min(1, Math.max(0, credited) / full) : 0;
    for (const piece of credits) {
        const key = `${piece.hrid}@${piece.enhancementLevel || 0}`;
        out.set(key, (out.get(key) || 0) + piece.price * share);
    }
    return out;
}

/**
 * The gold the shared pieces fetch, over every level one item was quoted at.
 *
 * Kits can read one physical piece at different levels (a saved loadout's stale level), so the levels are
 * matched to the copies held: those held at the quoted level first, then the highest, never more levels than
 * copies. With no inventory, or an item it does not know, each quoted level is taken as a copy of its own (the
 * rule of the advisor's `capCreditsToOwnedCopies`).
 *
 * @param {Map<number, number>} levels - Quoted level → the dearest sale quoted for it
 * @param {string} hrid - The piece
 * @param {Array<Object>|null} inventory - The live character's items, null to match nothing
 * @returns {number} Gold
 */
function creditedSales(levels, hrid, inventory) {
    const held = (inventory || []).filter((item) => item?.itemHrid === hrid && item.count !== 0);
    if (!held.length) return [...levels.values()].reduce((sum, price) => sum + price, 0);
    const unused = held.flatMap((item) =>
        Array(Math.min(Number(item.count) || 1, levels.size)).fill(item.enhancementLevel || 0)
    );
    let copies = unused.length;
    let total = 0;
    const unmatched = [];
    for (const [level, price] of [...levels].sort((a, b) => b[0] - a[0])) {
        const at = unused.indexOf(level);
        if (at < 0) {
            unmatched.push(price);
            continue;
        }
        unused.splice(at, 1);
        copies--;
        total += price;
    }
    return total + unmatched.slice(0, copies).reduce((sum, price) => sum + price, 0);
}

/**
 * What each of several rows costs when they are bought together, in order.
 *
 * Each row's own cost is net of selling the piece it replaces. One piece can be worn in several skills' kits, so
 * two rows for different skills can each count on the same sale; it is sold once, as the merged rows already
 * price it. A row gets back whatever its sales do not add to what the rows before it already fetch.
 *
 * @param {Array<Object>} rows - Skilling analysis rows, in the order taken
 * @param {Array<Object>|null} [inventory] - The live character's items; null for an imported profile's rows
 * @returns {Array<{gold: number|null, tokens: number, cowbells: number}>} Parallel to `rows`; sum with `sumCosts`
 */
export function costsTogether(rows, inventory = null) {
    const sold = new Map();
    return rows.map((row) => {
        const cost = rowCost(row);
        for (const [key, price] of rowSales(row)) {
            const [hrid, level] = key.split('@');
            const levels = sold.get(hrid) || new Map();
            sold.set(hrid, levels);
            const before = creditedSales(levels, hrid, inventory);
            levels.set(Number(level), Math.max(price, levels.get(Number(level)) || 0));
            cost.gold += price - (creditedSales(levels, hrid, inventory) - before);
        }
        return cost;
    });
}

/** Gold to rank on: a refund is no better than free, an unpriced row is never free. */
function rankGold(cost) {
    return cost.gold === null ? Infinity : Math.max(0, cost.gold);
}

// ─── Exclusivity ─────────────────────────────────────────────────────────────

/**
 * Whether two candidates are alternatives for the same thing, so that only one
 * can be taken.
 *
 * - The same shrine, community buff or labyrinth token at two levels.
 * - Two pieces for one equipment slot: a swap and another swap for the same
 *   slot, or the same item enhanced to two levels. Gear for different skills
 *   goes into different kits and so does not collide, and neither do
 *   enhancements of different items that merely share a slot (a milking top and
 *   a woodcutting top are worn in different rooms). Gear for a skill against an
 *   enhancement of anything in that slot is treated as a collision: whether the
 *   enhanced item is the one in that skill's kit depends on a setup this check
 *   does not see, and taking both could count the slot twice.
 *
 * @param {Object} a - Candidate
 * @param {Object} b - Candidate
 * @returns {boolean}
 */
export function skillingCandidatesConflict(a, b) {
    if (!a || !b) return false;
    if (a.members || b.members) {
        return (a.members || [a]).some((x) => (b.members || [b]).some((y) => skillingCandidatesConflict(x, y)));
    }
    if (a.type === 'labyrinth_buff' || b.type === 'labyrinth_buff') {
        return a.type === b.type && a.editorKey === b.editorKey;
    }
    if (a.type === 'community_buff' || b.type === 'community_buff') {
        return a.type === b.type && a.buffKey === b.buffKey;
    }
    if (a.type === 'guild_shrine' || b.type === 'guild_shrine') {
        return a.type === b.type && a.buffHrid === b.buffHrid;
    }
    if (!a.slot || a.slot !== b.slot) return false;
    if (a.skillKey && b.skillKey) return a.skillKey === b.skillKey;
    if (!a.skillKey && !b.skillKey) return a.currentHrid === b.currentHrid;
    return true;
}

/**
 * Resolve a set of picks to one upgrade per slot.
 *
 * Picks come in the order they were made. A later pick that collides with an
 * earlier one replaces it, which is the natural reading of choosing a second
 * option for something already chosen.
 *
 * @param {Array<Object>} rows - Skilling analysis rows, in pick order
 * @returns {{kept: Array<Object>, dropped: Array<{row: Object, replacedBy: Object}>}}
 */
export function resolveSlotConflicts(rows) {
    let kept = [];
    const dropped = [];
    for (const row of rows) {
        const clashing = kept.filter((earlier) => skillingCandidatesConflict(earlier.candidate, row.candidate));
        for (const earlier of clashing) dropped.push({ row: earlier, replacedBy: row });
        kept = kept.filter((earlier) => !clashing.includes(earlier));
        kept.push(row);
    }
    return { kept, dropped };
}

// ─── Combine checked rows ────────────────────────────────────────────────────

/**
 * Sim several upgrades together.
 *
 * @param {Object} params
 * @param {Array<Object>} params.rows - Picked rows, in pick order
 * @param {SkillingSetup} params.baseSetup
 * @param {function(SkillingSetup, number|Object): {clearRate: number, xpPerRoom: number}} params.evaluate
 * @param {number|Object} params.roomLevel - What the table was measured at
 * @param {string|null} [params.targetSkill]
 * @param {function(SkillingSetup): Promise<Object>} [params.measureMax] - Room-level search of a setup
 * @param {Array<Object>|null} [params.inventory] - The live character's items, see `costsTogether`
 * @returns {Promise<Object>} `{ kept, dropped, baseline, clearRate, clearRateDelta, xpPerRoom,
 *   xpPerRoomDelta, costs, goldPerPct, maxRoomLevel, floor }`
 */
export async function simulateCombination({
    rows,
    baseSetup,
    evaluate,
    roomLevel,
    targetSkill = null,
    measureMax,
    inventory = null,
}) {
    const { kept, dropped } = resolveSlotConflicts(rows);
    let setup = baseSetup;
    for (const row of kept) setup = applySkillingCandidate(setup, row.candidate, targetSkill);

    const baseline = evaluate(baseSetup, roomLevel);
    const combined = evaluate(setup, roomLevel);
    const clearRateDelta = combined.clearRate - baseline.clearRate;
    const costs = sumCosts(costsTogether(kept, inventory));

    let maxRoomLevel = null;
    let floor = null;
    if (measureMax) {
        const found = await measureMax(setup);
        if (found?.cleared && !found?.aborted) {
            maxRoomLevel = found.maxLevel;
            floor = labyrinthFloorForLevel(found.maxLevel);
        }
    }

    return {
        kept,
        dropped,
        baseline,
        clearRate: combined.clearRate,
        clearRateDelta,
        xpPerRoom: combined.xpPerRoom,
        xpPerRoomDelta: combined.xpPerRoom - baseline.xpPerRoom,
        costs,
        // Gold per point of clear rate; absent when nothing is priced in gold, when any checked row is
        // unpriced (the priced part is not the cost of the gain) or the set does not help, rather than a
        // zero that reads as free
        goldPerPct:
            clearRateDelta > GAIN_EPSILON && costs.gold > 0 && !(costs.unpriced > 0)
                ? Math.round(costs.gold / (clearRateDelta * 100))
                : null,
        maxRoomLevel,
        floor,
    };
}

// ─── Goal planner ────────────────────────────────────────────────────────────

/**
 * The candidates a plan weighs: rows that helped on their own, with the priced
 * ones capped at the best by gold per point.
 *
 * @param {Array<Object>} rows - Skilling analysis rows
 * @param {number} [cap=PLAN_CANDIDATE_CAP] - Priced rows to keep
 * @param {function(Object): number} [deltaOf] - The clear-rate gain to judge a row by; defaults to the
 *   table's, which was measured at the analyzed room level
 * @returns {Array<Object>}
 */
export function selectPlanPool(rows, cap = PLAN_CANDIDATE_CAP, deltaOf = (r) => r.clearRateDelta || 0) {
    const helpful = (Array.isArray(rows) ? rows : []).filter(
        (r) => r?.candidate && r.metricType !== 'xpPerRoom' && deltaOf(r) > GAIN_EPSILON
    );
    const unpriced = helpful.filter((r) => r.costType === 'token' || r.costType === 'community');
    const priced = helpful
        .filter((r) => !unpriced.includes(r))
        .map((row) => ({ row, ratio: rankGold(rowCost(row)) / (deltaOf(row) * 100) }))
        .sort((a, b) => {
            if (a.ratio !== b.ratio) return a.ratio < b.ratio ? -1 : 1;
            return deltaOf(b.row) - deltaOf(a.row);
        })
        .slice(0, Math.max(0, Math.floor(Number(cap) || 0)))
        .map((entry) => entry.row);
    return [...unpriced, ...priced];
}

/**
 * Choose this step's upgrade among the ones that helped.
 *
 * Far from the goal the best value is the cheapest per point of clear rate
 * gained. Once any one upgrade finishes the job, the cheapest of those wins
 * instead: paying for gain beyond the goal is waste, and a cheap upgrade that
 * gets there outright beats a better-value one that leaves a remainder.
 *
 * @param {Array<{cost: Object, gain: number, rate: number}>} trials
 * @param {number} goalRate
 * @returns {Object} The chosen trial
 */
function pickStep(trials, goalRate) {
    const finishers = trials.filter((t) => t.rate >= goalRate - RATE_EPSILON);
    const compare = (a, b, key) => {
        if (key(a) !== key(b)) return key(a) < key(b) ? -1 : 1;
        return 0;
    };
    if (finishers.length) {
        return [...finishers].sort(
            (a, b) =>
                compare(a, b, (t) => rankGold(t.cost)) ||
                compare(a, b, (t) => t.cost.tokens) ||
                compare(a, b, (t) => t.cost.cowbells) ||
                b.rate - a.rate
        )[0];
    }
    return [...trials].sort(
        (a, b) =>
            compare(a, b, (t) => rankGold(t.cost) / t.gain) ||
            compare(a, b, (t) => t.cost.tokens / t.gain) ||
            compare(a, b, (t) => t.cost.cowbells / t.gain) ||
            b.gain - a.gain
    )[0];
}

/** Simulations the improvement pass may spend after the greedy plan. */
export const PLAN_IMPROVE_SIM_BUDGET = 120;
/** Rows the last pass combines freely: every set of this many is few enough to list (2^14 at most) */
const PLAN_COMBINE_ROWS = 14;

/**
 * Build a good plan from the candidates to a goal.
 *
 * Every candidate is first simulated alone at the goal level, so the pool is
 * ranked on the gain that matters there (a row measured at an easier analyzed
 * level can show no gain at all at the floor's exit room). Then, greedily, one
 * upgrade at a time: every remaining candidate is simulated on top of the ones
 * already chosen (applied together to the setup and re-run, not summed), the
 * best value is taken, and the rest of that candidate's slot is closed off. It
 * stops when the average clear rate at the goal level meets the bar, or when
 * nothing left helps.
 *
 * Greedy by value is not guaranteed cheapest, so a plan that reaches the goal
 * then gets a bounded improvement pass: drop any step, or swap a step for one or
 * two unchosen candidates, then try the cheaper sets left whole (see
 * `setsByPromise`), re-simulating the combination, keeping any cheaper set that
 * still meets the goal. The result is the best plan found, not a proof
 * of the cheapest one.
 *
 * The pool is capped for speed. A plan that falls short while the cap left priced candidates out runs
 * once more over all of them, reusing the baseline and ranking sims, so "not reachable" always means
 * every helpful candidate was weighed. A cheaper plan found within the cap is never retried.
 *
 * A candidate is only in the pool if it moved the clear rate on its own, so an
 * upgrade that helps only alongside another is never found; and slot closure
 * means a slot is upgraded once, not walked up level after level.
 *
 * @param {Object} params
 * @param {SkillingSetup} params.baseSetup
 * @param {Array<Object>} params.rows - Skilling analysis rows
 * @param {function(SkillingSetup, number|Object): {clearRate: number, xpPerRoom: number}} params.evaluate
 * @param {number|Object} params.goalRoomLevel - Room level(s) the goal rate is measured at
 * @param {number} params.goalRate - Clear-rate bar (0-1)
 * @param {string|null} [params.targetSkill]
 * @param {number} [params.candidateCap=PLAN_CANDIDATE_CAP]
 * @param {Function} [params.abortSignal]
 * @param {function({current: number, total: number, description: string, fraction: number}): void} [params.onProgress]
 *   `fraction` is the whole plan's progress (0-1): it only moves forward, ending below 1 until the plan
 *   returns; `current` and `total` are the detail within the current step
 * @param {function(SkillingSetup): Promise<Object>} [params.measureMax] - Room-level search of a setup
 * @param {function(): Promise<void>} [params.yieldFn]
 * @param {Array<Object>|null} [params.inventory] - The live character's items, see `costsTogether`
 * @returns {Promise<Object>} `{ steps, reached, aborted, baselineRate, finalRate, totals, poolSize, sims,
 *   improved, improveSims }`, plus `weighedAll` (the full pool's size) when a retry ran
 */
export async function planSkillingGoal(params) {
    const shared = { sims: 0, high: 0, emit: params.onProgress || null };
    const first = await planPass(params, shared, params.candidateCap ?? PLAN_CANDIDATE_CAP, null, false);
    // Only a plan that came up short retries, and only when the cap left priced rows out: a cap that
    // hid the one candidate that reaches the goal would otherwise report "not reachable" wrongly
    if (first.result.aborted || first.result.reached || !first.trimmed) return first.result;
    shared.floor = shared.high;
    const second = await planPass(params, shared, Infinity, first.reuse, true);
    // A retry that reaches the goal always wins. Otherwise the better of the two is kept: greedy over more
    // candidates can take a slot from a stronger pick and end lower than the capped run did. Either way the
    // retry weighed the whole pool, so the verdict can say so
    const best = !second.result.reached && first.result.finalRate > second.result.finalRate ? first : second;
    return {
        ...best.result,
        aborted: second.result.aborted,
        sims: shared.sims,
        weighedAll: second.result.poolSize,
    };
}

/**
 * One planning run over at most `cap` priced candidates.
 *
 * @param {Object} params - The `planSkillingGoal` params
 * @param {Object} shared - Simulation count, carried across a retry so the total adds up, and the
 *   progress high-water mark so the bar never moves back
 * @param {number} cap - Priced rows to weigh
 * @param {{baseline: Object, eligible: Array<Object>, goalDelta: Map}|null} reuse - A prior run's baseline
 *   and goal-level ranking, so a retry does not pay for them again
 * @param {boolean} retry - Whether this is the full-pool rerun (labels progress)
 * @returns {Promise<{result: Object, trimmed: boolean, reuse: Object|null}>}
 */
async function planPass(params, shared, cap, reuse, retry) {
    const {
        baseSetup,
        rows,
        evaluate,
        goalRoomLevel,
        goalRate,
        targetSkill = null,
        abortSignal = null,
        measureMax = null,
        yieldFn = defaultYield,
        inventory = null,
    } = params;

    // The first run owns the bar up to 60%, the retry the rest up to 95%. Within a run: ranking is the
    // first tenth; then the larger of the share of the way from the baseline to the goal and a step
    // curve that slows without ever finishing, since how many steps it takes is not known ahead
    const lo = retry ? Math.max(shared.floor || 0, 0.6) : 0;
    const hi = retry ? 0.95 : 0.6;
    const report = (inner, event) => {
        if (!shared.emit) return;
        shared.high = Math.max(shared.high, lo + (hi - lo) * Math.min(1, Math.max(0, inner)));
        shared.emit({ ...event, fraction: shared.high });
    };
    const stepInner = (stepsDone, withinStep) => {
        const walked = goalRate > baselineRate ? (current.clearRate - baselineRate) / (goalRate - baselineRate) : 1;
        const curve = 1 - 1 / (1 + 0.15 * (stepsDone + withinStep));
        return 0.1 + 0.88 * Math.min(1, Math.max(0, walked, curve));
    };

    const run = (setup) => {
        shared.sims++;
        return evaluate(setup, goalRoomLevel);
    };

    let setup = baseSetup;
    const baseline = reuse ? reuse.baseline : run(setup);
    let current = baseline;
    const baselineRate = current.clearRate;
    const applied = [];
    const steps = [];
    let aborted = false;

    // Rank on the gain at the goal level. One simulation per eligible row, once;
    // skipped when there is nothing to buy.
    let pool = [];
    let trimmed = false;
    let ranking = reuse;
    if (current.clearRate < goalRate - RATE_EPSILON) {
        const eligible = reuse
            ? reuse.eligible
            : (Array.isArray(rows) ? rows : []).filter((r) => r?.candidate && r.metricType !== 'xpPerRoom');
        const goalDelta = reuse ? reuse.goalDelta : new Map();
        for (let i = 0; !reuse && i < eligible.length; i++) {
            if (abortSignal?.()) {
                aborted = true;
                break;
            }
            await yieldFn();
            report(0.1 * (i / eligible.length), {
                current: i,
                total: eligible.length,
                description: `Ranking at the goal, ${i + 1} of ${eligible.length}: ${eligible[i].candidate.description || 'upgrade'}`,
            });
            const alone = run(applySkillingCandidate(baseSetup, eligible[i].candidate, targetSkill));
            goalDelta.set(eligible[i], alone.clearRate - baselineRate);
        }
        if (!aborted) {
            const deltaOf = (r) => goalDelta.get(r) || 0;
            pool = selectPlanPool(eligible, cap, deltaOf);
            trimmed = Number.isFinite(cap) && selectPlanPool(eligible, Infinity, deltaOf).length > pool.length;
            ranking = { baseline, eligible, goalDelta };
        }
    }
    let remaining = [...pool];
    const gainOf = (row) => ranking?.goalDelta.get(row) || 0;

    while (!aborted && current.clearRate < goalRate - RATE_EPSILON) {
        // Closed off by what is already chosen: a slot is one choice
        remaining = remaining.filter(
            (row) => !applied.some((a) => skillingCandidatesConflict(a.candidate, row.candidate))
        );
        if (!remaining.length) break;

        const trials = [];
        for (let i = 0; i < remaining.length; i++) {
            if (abortSignal?.()) {
                aborted = true;
                break;
            }
            await yieldFn();
            const row = remaining[i];
            report(stepInner(steps.length, i / remaining.length), {
                current: i,
                total: remaining.length,
                description: `Step ${steps.length + 1}, ${retry ? 'every candidate, ' : ''}trying ${i + 1} of ${remaining.length}: ${row.candidate?.description || 'upgrade'}`,
            });
            const trialSetup = applySkillingCandidate(setup, row.candidate, targetSkill);
            const result = run(trialSetup);
            const gain = result.clearRate - current.clearRate;
            if (gain > GAIN_EPSILON) {
                trials.push({
                    row,
                    setup: trialSetup,
                    result,
                    rate: result.clearRate,
                    gain,
                    cost: costsTogether([...applied, row], inventory).at(-1),
                });
            }
        }
        if (aborted || !trials.length) break;

        const chosen = pickStep(trials, goalRate);
        applied.push(chosen.row);
        remaining = remaining.filter((row) => row !== chosen.row);
        setup = chosen.setup;
        current = chosen.result;

        const step = {
            index: steps.length + 1,
            row: chosen.row,
            description: chosen.row.candidate?.description || 'Upgrade',
            cost: chosen.cost,
            cumulative: sumCosts(costsTogether(applied, inventory)),
            clearRate: current.clearRate,
            gain: chosen.gain,
            maxRoomLevel: null,
            floor: null,
        };
        if (measureMax) {
            report(stepInner(steps.length + 1, 0), {
                current: remaining.length,
                total: remaining.length,
                description: `Step ${steps.length + 1}: measuring its max room level`,
            });
            const found = await measureMax(setup);
            if (found?.aborted) aborted = true;
            else if (found?.cleared) {
                step.maxRoomLevel = found.maxLevel;
                step.floor = labyrinthFloorForLevel(found.maxLevel);
            }
        }
        steps.push(step);
        if (aborted) break;
    }

    let chosen = applied;
    // Short with every candidate weighed: a slot taken by a good-value row may have shut out the stronger one that
    // reaches. (A capped run is not final: the retry with the full pool swaps instead.)
    if (!aborted && !trimmed && applied.length && current.clearRate < goalRate - RATE_EPSILON) {
        const swapped = await swapForReach({
            chosen: applied,
            rate: current.clearRate,
            pool,
            gainOf,
            goalRate,
            measure: (set) => {
                report(0.98, {
                    current: 1,
                    total: 1,
                    description: 'Short of the goal: trying stronger upgrades for the slots taken',
                });
                return run(set.reduce((acc, row) => applySkillingCandidate(acc, row.candidate, targetSkill), baseSetup))
                    .clearRate;
            },
            abortSignal,
            yieldFn,
        });
        if (abortSignal?.()) aborted = true;
        else if (swapped) {
            chosen = swapped.set;
            current = { ...current, clearRate: swapped.rate };
        }
    }

    const greedySims = shared.sims;
    let improved = false;
    if (!aborted && chosen.length && current.clearRate >= goalRate - RATE_EPSILON) {
        const better = await improvePlan({
            chosen,
            unchosen: pool.filter((row) => !chosen.includes(row)),
            gainOf,
            reaches: (set) => {
                report(0.98, {
                    current: 1,
                    total: 1,
                    description: 'Looking for a cheaper set that still reaches the goal',
                });
                const setupOf = set.reduce(
                    (acc, row) => applySkillingCandidate(acc, row.candidate, targetSkill),
                    baseSetup
                );
                return run(setupOf).clearRate >= goalRate - RATE_EPSILON;
            },
            budget: () => PLAN_IMPROVE_SIM_BUDGET - (shared.sims - greedySims),
            abortSignal,
            yieldFn,
            inventory,
        });
        // A Stop during the improvement pass is a stopped search, not a best plan
        if (abortSignal?.()) aborted = true;
        if (better && !aborted) {
            // Only the greedy set is "the greedy one" the summary line compares with
            improved = chosen === applied;
            chosen = better;
        }
    }
    // Also after a Stop: a set swapped in before it is what the totals describe, so the steps must be it too
    if (chosen !== applied) {
        // The steps are re-derived for the new set, in order, so each row's
        // clear rate is the one after that step and the ones before it
        steps.length = 0;
        let walk = baseSetup;
        let before = baselineRate;
        const costs = costsTogether(chosen, inventory);
        for (const row of chosen) {
            walk = applySkillingCandidate(walk, row.candidate, targetSkill);
            current = run(walk);
            const step = {
                index: steps.length + 1,
                row,
                description: row.candidate?.description || 'Upgrade',
                cost: costs[steps.length],
                cumulative: sumCosts(costs.slice(0, steps.length + 1)),
                clearRate: current.clearRate,
                gain: current.clearRate - before,
                maxRoomLevel: null,
                floor: null,
            };
            before = current.clearRate;
            if (measureMax && !aborted) {
                report(0.98, {
                    current: 1,
                    total: 1,
                    description: `Measuring the final set, step ${steps.length + 1}`,
                });
                const found = await measureMax(walk);
                if (found?.aborted) aborted = true;
                else if (found?.cleared) {
                    step.maxRoomLevel = found.maxLevel;
                    step.floor = labyrinthFloorForLevel(found.maxLevel);
                }
            }
            steps.push(step);
        }
    }

    return {
        result: {
            steps,
            reached: current.clearRate >= goalRate - RATE_EPSILON,
            aborted,
            baselineRate,
            finalRate: current.clearRate,
            totals: sumCosts(costsTogether(chosen, inventory)),
            poolSize: pool.length,
            sims: shared.sims,
            improved,
            improveSims: shared.sims - greedySims,
        },
        trimmed,
        reuse: ranking,
    };
}

/**
 * Raise a plan that fell short by swapping, one row at a time, the unchosen row that lifts the clear rate most in
 * place of whatever it conflicts with, until the goal is met or no swap helps; then by trying full sets whole, the
 * most promising first (all within the simulation budget).
 *
 * @param {Object} params
 * @param {Array<Object>} params.chosen - The greedy plan, in order
 * @param {number} params.rate - Its clear rate
 * @param {Array<Object>} params.pool - Every row weighed
 * @param {function(Object): number} params.gainOf - A row's gain alone at the goal
 * @param {number} params.goalRate
 * @param {function(Array<Object>): number} params.measure - Simulates a set; its clear rate
 * @param {Function} [params.abortSignal]
 * @param {function(): Promise<void>} params.yieldFn
 * @returns {Promise<{set: Array<Object>, rate: number}|null>} The stronger set, or null when none was found
 */
async function swapForReach({ chosen, rate, pool, gainOf, goalRate, measure, abortSignal, yieldFn }) {
    let best = { set: chosen, rate };
    let budget = PLAN_IMPROVE_SIM_BUDGET;
    while (best.rate < goalRate - RATE_EPSILON) {
        const from = best;
        for (const row of pool) {
            if (from.set.includes(row)) continue;
            if (budget-- <= 0 || abortSignal?.()) return best.set === chosen ? null : best;
            await yieldFn();
            const kept = from.set.filter((other) => !skillingCandidatesConflict(other.candidate, row.candidate));
            const set = [...kept, row];
            const reached = measure(set);
            if (reached > best.rate + GAIN_EPSILON) best = { set, rate: reached };
        }
        if (best === from) break;
    }
    // One swap at a time cannot trade a piece worn in several kits for the two that beat it together: the sets that
    // promise most are tried whole. Only full ones: a set with room for one more row is beaten by the one that takes it
    if (best.rate < goalRate - RATE_EPSILON && pool.some((row) => !best.set.includes(row))) {
        for (const set of setsByPromise(best.set, pool, gainOf)) {
            const clash = (row) => set.some((other) => skillingCandidatesConflict(other.candidate, row.candidate));
            if (!pool.every((row) => set.includes(row) || clash(row))) continue;
            if (budget-- <= 0 || abortSignal?.()) break;
            await yieldFn();
            const reached = measure(set);
            if (reached > best.rate + GAIN_EPSILON) best = { set, rate: reached };
            if (best.rate >= goalRate - RATE_EPSILON) break;
        }
    }
    return best.set === chosen ? null : best;
}

/**
 * Every set of upgrades that can be worn together, the most promising first: by the sum of what each gains alone at
 * the goal. Drawn from the plan's own rows and the strongest others, {@link PLAN_COMBINE_ROWS} in all.
 *
 * @param {Array<Object>} chosen - The plan so far, always among the rows combined
 * @param {Array<Object>} pool - Every row weighed
 * @param {function(Object): number} gainOf - A row's gain alone at the goal
 * @returns {Array<Array<Object>>} Sets, never empty ones
 */
function setsByPromise(chosen, pool, gainOf) {
    const others = pool.filter((row) => !chosen.includes(row)).sort((a, b) => gainOf(b) - gainOf(a));
    const rows = [...chosen, ...others].slice(0, PLAN_COMBINE_ROWS);
    const sets = [];
    const extend = (from, set, promise) => {
        for (let i = from; i < rows.length; i++) {
            if (set.some((row) => skillingCandidatesConflict(row.candidate, rows[i].candidate))) continue;
            const next = { set: [...set, rows[i]], promise: promise + gainOf(rows[i]) };
            sets.push(next);
            extend(i + 1, next.set, next.promise);
        }
    };
    extend(0, [], 0);
    return sets.sort((a, b) => b.promise - a.promise).map((entry) => entry.set);
}

/**
 * Try to find a cheaper set than the greedy one that still reaches the goal.
 *
 * Moves, in order: drop a step; swap a step for one unchosen candidate; swap a
 * step for two; then any other cheaper set, the most promising first. A set is only simulated if it is cheaper than the best so far
 * (gold, then tokens, then fewer upgrades), so most moves cost nothing. Takes
 * the first improvement and starts over, within the simulation budget.
 *
 * @param {Object} params
 * @param {Array<Object>} params.chosen - The greedy plan, in order
 * @param {Array<Object>} params.unchosen - Pool rows not in it
 * @param {function(Object): number} params.gainOf - A row's gain alone at the goal
 * @param {function(Array<Object>): boolean} params.reaches - Simulates a set; true when it meets the goal
 * @param {function(): number} params.budget - Simulations left
 * @param {Function} [params.abortSignal]
 * @param {function(): Promise<void>} params.yieldFn
 * @param {Array<Object>|null} params.inventory - See `costsTogether`
 * @returns {Promise<Array<Object>|null>} A cheaper set, or null when none was found
 */
async function improvePlan({ chosen, unchosen, gainOf, reaches, budget, abortSignal, yieldFn, inventory }) {
    const price = (set) => {
        const total = sumCosts(costsTogether(set, inventory));
        return {
            gold: total.unpriced ? Infinity : total.gold,
            tokens: total.tokens,
            cowbells: total.cowbells,
            n: set.length,
        };
    };
    const cheaper = (a, b) => {
        if (a.gold !== b.gold) return a.gold < b.gold;
        if (a.tokens !== b.tokens) return a.tokens < b.tokens;
        if (a.cowbells !== b.cowbells) return a.cowbells < b.cowbells;
        return a.n < b.n;
    };
    const compatible = (set) =>
        set.every((a, i) => set.every((b, j) => i >= j || !skillingCandidatesConflict(a.candidate, b.candidate)));

    // Sets already simulated and found short, so the last pass does not pay for them again
    const all = [...chosen, ...unchosen];
    const idOf = (set) =>
        set
            .map((row) => all.indexOf(row))
            .sort((a, b) => a - b)
            .join();
    const short = new Set();

    let best = chosen;
    let found = false;
    let progress = true;
    while (progress) {
        progress = false;
        const current = best;
        const others = unchosen.filter((row) => !current.includes(row));
        const proposals = [];
        for (let i = 0; i < best.length; i++) {
            const rest = best.filter((_, k) => k !== i);
            proposals.push(rest);
            for (const u of others) proposals.push([...rest, u]);
        }
        for (let i = 0; i < best.length; i++) {
            const rest = best.filter((_, k) => k !== i);
            for (let a = 0; a < others.length; a++) {
                for (let b = a + 1; b < others.length; b++) proposals.push([...rest, others[a], others[b]]);
            }
        }
        for (const set of proposals) {
            if (!set.length || !compatible(set) || !cheaper(price(set), price(best))) continue;
            if (budget() <= 0 || abortSignal?.()) return found ? best : null;
            await yieldFn();
            if (reaches(set)) {
                best = set;
                found = true;
                progress = true;
                break;
            }
            short.add(idOf(set));
        }
    }
    // What the moves cannot get to (one upgrade in place of two, two for two): with the simulations left, the cheaper
    // sets are tried whole, the most promising first
    for (const set of setsByPromise(best, all, gainOf)) {
        if (short.has(idOf(set)) || !cheaper(price(set), price(best))) continue;
        if (budget() <= 0 || abortSignal?.()) break;
        await yieldFn();
        if (reaches(set)) {
            best = set;
            found = true;
        }
    }
    return found ? best : null;
}

/**
 * The room level the goal is measured at, when the goal is a floor.
 * @param {number} floor - Target floor
 * @returns {number} Room level, 0 when no floor is set
 */
export function goalLevelForFloor(floor) {
    return labyrinthFloorClearLevel(floor);
}

// ─── Rendering ───────────────────────────────────────────────────────────────

const number = (value) => Math.round(value).toLocaleString('en-US');

function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * A cost in words: "1,200,000 gold + 40 tokens". Gold that has no price says so
 * rather than reading as free.
 *
 * @param {{gold: number|null, tokens: number, cowbells: number, unpriced?: number}} cost
 * @param {{short?: boolean}} [options] - `short`: the compact form a table cell uses ("1.2M gold")
 * @returns {string}
 */
export function describeCost(cost, { short = false } = {}) {
    const fmt = short ? (value) => (isLargeFigure(value) ? shortFigure(value) : number(value)) : number;
    const parts = [];
    if (cost.gold === null) parts.push('unpriced');
    else if (cost.gold !== 0) parts.push(`${fmt(cost.gold)} gold`);
    if (cost.tokens) parts.push(`${fmt(cost.tokens)} tokens`);
    if (cost.cowbells) parts.push(`${fmt(cost.cowbells)} cowbells/min`);
    if (!parts.length) return cost.unpriced ? `${cost.unpriced} unpriced` : 'free';
    if (cost.unpriced) parts.push(`${cost.unpriced} unpriced`);
    return parts.join(' + ');
}

const pct = (rate) => `${(rate * 100).toFixed(1)}%`;
const levelCell = (level, floor) => (level ? `L${level} · F${floor}` : '—');
const TD = 'padding:3px 4px; text-align:right; white-space:nowrap;';
const TD_NAME = 'padding:3px 4px; color:#e0e0e0; text-align:left; white-space:normal; overflow-wrap:anywhere;';
const TH = 'text-align:right; padding:4px; color:#888; border-bottom:1px solid #333;';
const TH_LEFT = 'text-align:left; padding:4px; color:#888; border-bottom:1px solid #333;';

/**
 * The plan as a table plus a closing line.
 *
 * @param {Object} plan - From `planSkillingGoal`
 * @param {Object} view
 * @param {string} view.goalText - What the goal was, e.g. "70% clear at floor 3 (room level 80)"
 * @param {boolean} [view.showLevels] - Whether steps carry a measured max level
 * @returns {string} HTML
 */
export function renderPlanHtml(plan, { goalText, showLevels = false }) {
    let html = `<div style="color:#e0e0e0; font-weight:700; font-size:12px; margin-bottom:4px;">Plan to goal</div>`;
    html += `<div style="color:#888; font-size:11px; margin-bottom:6px;">Goal: ${esc(goalText)}. Starts at ${pct(plan.baselineRate)}; ${plan.poolSize} candidates weighed per step, ${plan.sims} simulations${plan.improved ? ' (a cheaper set than the greedy one was found)' : ''}.</div>`;
    if (plan.steps.length) {
        html +=
            '<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;"><thead><tr>';
        html += `<th style="${TH_LEFT}">#</th><th style="${TH_LEFT}">Upgrade</th><th style="${TH}">Step cost</th>`;
        html += `<th style="${TH}">Total cost</th><th style="${TH}">Clear</th>`;
        if (showLevels) html += `<th style="${TH}">Max level</th>`;
        html += '</tr></thead><tbody>';
        for (const step of plan.steps) {
            // The cells print the short form; a step with a large figure opens to the exact costs
            const exact = [
                ['Step cost', step.cost],
                ['Total cost', step.cumulative],
            ].filter(([, c]) => describeCost(c, { short: true }) !== describeCost(c));
            html += `<tr data-plan-step="${step.index}" style="border-bottom:1px solid #1a1a1a;${exact.length ? ' cursor:pointer;' : ''}"${
                exact.length ? ` data-exact-row="step-${step.index}"` : ''
            }>`;
            html += `<td style="${TD_NAME} width:1%;">${step.index}</td><td style="${TD_NAME}">${esc(step.description)}</td>`;
            html += `<td style="${TD} color:#ccc;">${esc(describeCost(step.cost, { short: true }))}</td>`;
            html += `<td style="${TD} color:#ccc;">${esc(describeCost(step.cumulative, { short: true }))}</td>`;
            html += `<td style="${TD} color:#4caf50; font-weight:600;">${pct(step.clearRate)}</td>`;
            if (showLevels) html += `<td style="${TD} color:#ccc;">${levelCell(step.maxRoomLevel, step.floor)}</td>`;
            html += '</tr>';
            if (exact.length) {
                html +=
                    `<tr data-exact-detail="step-${step.index}" style="display:none;">` +
                    `<td colspan="${showLevels ? 6 : 5}" style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222; font-size:11px; color:#aaa;">` +
                    `Exact: ${exact.map(([label, c]) => `${label} <b style="color:#e0e0e0;">${esc(describeCost(c))}</b>`).join(' · ')}` +
                    `</td></tr>`;
            }
        }
        html += '</tbody></table></div>';
    }
    let verdict;
    if (plan.aborted) {
        verdict = `Stopped early at ${pct(plan.finalRate)} after ${plan.steps.length} steps.`;
    } else if (plan.reached) {
        verdict = plan.steps.length
            ? `Best plan found reaches the goal at total ${describeCost(plan.totals)}.`
            : `Already at the goal: ${pct(plan.finalRate)} without buying anything.`;
    } else {
        const weighed = plan.weighedAll ?? plan.poolSize;
        verdict = weighed
            ? `Not reachable even weighing all ${weighed} candidate${weighed === 1 ? '' : 's'} (best reached ${pct(plan.finalRate)}).`
            : `Not reachable with these candidates (best reached ${pct(plan.finalRate)}).`;
    }
    html += `<div data-plan-verdict style="margin-top:6px; font-size:12px; font-weight:600; color:${plan.reached && !plan.aborted ? '#4caf50' : '#ff9800'};">${esc(verdict)}</div>`;
    return html;
}

/**
 * The combined result of several checked upgrades.
 *
 * @param {Object} combo - From `simulateCombination`
 * @param {Object} view
 * @param {boolean} [view.showLevels]
 * @returns {string} HTML
 */
export function renderCombinationHtml(combo, { showLevels = false } = {}) {
    const delta = combo.clearRateDelta * 100;
    const names = combo.kept.map((row) => esc(row.candidate?.description || 'Upgrade')).join('; ');
    let html = `<div style="color:#e0e0e0; font-weight:700; font-size:12px; margin-bottom:4px;">Upgrades together</div>`;
    html += `<div style="color:#888; font-size:11px; margin-bottom:4px;">${names}</div>`;
    for (const { row, replacedBy } of combo.dropped) {
        html +=
            `<div data-combo-conflict style="color:#ff9800; font-size:11px;">` +
            `${esc(row.candidate?.description)} and ${esc(replacedBy.candidate?.description)} are for the same slot; ` +
            `the later one was taken.</div>`;
    }
    html +=
        '<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px; margin-top:4px;"><thead><tr>';
    html += `<th style="${TH_LEFT}">Combined clear</th><th style="${TH}">Delta</th><th style="${TH}">XP/Room</th>`;
    html += `<th style="${TH}">Total cost</th><th style="${TH}">Gold/1%</th>`;
    if (showLevels) html += `<th style="${TH}">Max level</th>`;
    html += '</tr></thead><tbody><tr>';
    html += `<td style="${TD_NAME}" data-combo-clear>${pct(combo.clearRate)}</td>`;
    html += `<td style="${TD} color:${delta > 0 ? '#4caf50' : delta < 0 ? '#f44336' : '#888'}; font-weight:600;" data-combo-delta>${delta >= 0 ? '+' : ''}${delta.toFixed(2)}%</td>`;
    const xp = combo.xpPerRoomDelta;
    html += `<td style="${TD} color:#ccc;">${combo.xpPerRoom.toFixed(1)}${Math.abs(xp) > 1e-9 ? ` (${xp >= 0 ? '+' : ''}${xp.toFixed(1)})` : ''}</td>`;
    html += `<td style="${TD} color:#ccc;" data-combo-cost>${esc(describeCost(combo.costs, { short: true }))}</td>`;
    html += `<td style="${TD} color:#888;">${combo.goldPerPct === null ? '—' : isLargeFigure(combo.goldPerPct) ? shortFigure(combo.goldPerPct) : number(combo.goldPerPct)}</td>`;
    if (showLevels) html += `<td style="${TD} color:#ccc;">${levelCell(combo.maxRoomLevel, combo.floor)}</td>`;
    html += '</tr>';
    // The exact figures behind the short cells, when any is large
    const exact = [];
    if (describeCost(combo.costs, { short: true }) !== describeCost(combo.costs)) {
        exact.push(`Total cost <b style="color:#e0e0e0;">${esc(describeCost(combo.costs))}</b>`);
    }
    if (isLargeFigure(combo.goldPerPct)) {
        exact.push(`Gold/1% <b style="color:#e0e0e0;">${number(combo.goldPerPct)}</b>`);
    }
    if (exact.length) {
        html +=
            `<tr data-exact-detail="combo" style="display:none;"><td colspan="${showLevels ? 6 : 5}" ` +
            `style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222; font-size:11px; color:#aaa;">` +
            `Exact: ${exact.join(' · ')}</td></tr>`;
        html = html.replace('<tbody><tr>', '<tbody><tr data-exact-row="combo" style="cursor:pointer;">');
    }
    html += '</tbody></table></div>';
    return html;
}

/**
 * Work out, for each gear row, which rooms it moves and what it does to the
 * tries a full pass over the rooms takes.
 *
 * Fills `rooms` ({affected, total}), `tries` and `triesDelta` (the sum of
 * 1 / clear rate over the rooms run, before and after; the skilling model is
 * analytic, so unlike the combat table there is no sampling error to quote) and
 * keeps the room lines on the row for its expansion. A room that never clears
 * has infinite tries.
 *
 * @param {Object} params
 * @param {Array<Object>} params.rows - Skilling analysis rows; only gold rows are annotated
 * @param {SkillingSetup} params.baseSetup
 * @param {function(SkillingSetup, number|Object): Object} params.evaluate - Must report `perSkill`
 * @param {number|Object} params.roomLevel
 * @param {string|null} [params.targetSkill]
 * @param {Function} [params.abortSignal]
 * @param {function(): Promise<void>} [params.yieldFn]
 * @returns {Promise<void>}
 */
export async function annotateRoomsReached({
    rows,
    baseSetup,
    evaluate,
    roomLevel,
    targetSkill = null,
    abortSignal = null,
    yieldFn = defaultYield,
}) {
    for (const row of rows) {
        if (row.costType !== 'gold' || !row.candidate) continue;
        if (abortSignal?.()) return;
        await yieldFn();
        const lines = skillBreakdown({ baseSetup, candidate: row.candidate, evaluate, roomLevel, targetSkill });
        const before = lines.reduce((sum, l) => sum + l.triesBefore, 0);
        const after = lines.reduce((sum, l) => sum + l.triesAfter, 0);
        row.breakdownLines = lines;
        row.rooms = { affected: lines.filter((l) => l.affected).length, total: lines.length };
        row.tries = after;
        row.triesDelta = after - before;
    }
}

/**
 * The per-room breakdown of one upgrade, laid out like the combat Upgrade tab's
 * per-fight lines: the room on the left, before to after on the right, and
 * rooms the upgrade cannot touch named as such rather than dropped.
 *
 * @param {Array<Object>} lines - From `skillBreakdown`
 * @returns {string} HTML
 */
export function renderSkillBreakdownHtml(lines) {
    const tries = (value) => (Number.isFinite(value) ? value.toFixed(1) : '\u221e');
    return lines
        .map((line) => {
            const outcome = line.affected
                ? `${pct(line.before)} \u2192 ${pct(line.after)} ` +
                  `<span style="color:${line.delta > 0 ? '#4caf50' : '#f44336'};">(${line.delta >= 0 ? '+' : ''}${(line.delta * 100).toFixed(2)}%)</span> ` +
                  `<span style="color:${GAME_COLORS.textDim};">| ${tries(line.triesBefore)} \u2192 ${tries(line.triesAfter)} tries</span>`
                : `<span style="color:${GAME_COLORS.textDim};">unaffected \u2014 ${pct(line.before)} unchanged</span>`;
            return (
                `<div data-skill-breakdown-line="${esc(line.skillHrid)}" style="display:flex; justify-content:space-between; gap:10px; padding:2px 0;">` +
                `<span style="color:#aaa;">${esc(line.skillName)} <span style="color:${GAME_COLORS.textDim};">(Lv ${line.roomLevel})</span></span>` +
                `<span style="white-space:nowrap;">${outcome}</span></div>`
            );
        })
        .join('');
}
