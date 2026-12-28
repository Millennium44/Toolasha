/**
 * What a roadmap is told besides the character: which skills get which share of the day (from the queue unless the
 * player picked), what else comes in a day (from the net worth history unless the player typed it), and the pieces the
 * player does not want suggested.
 *
 * The saved record, one a character, is `roadmapInputs_<characterId>` in the settings store:
 * `{v: 1, characterId, horizonDays: {value, at}, shares: {value, at}, otherIncomePerDay: {value, at},
 * excluded: {[purchaseId]: {x: boolean, at}}}`. `value: null` means "work it out". Every field carries the time it was
 * set, so two devices are combined field by field; a piece taken off the excluded list stays as `x: false`, or the
 * other device's copy would bring the exclusion back.
 *
 * @typedef {import('../../utils/account-state.js').AccountState} AccountState
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { compareActionQueueOrder } from '../../utils/combat-actions.js';
import { getActionEfficiencyContext } from '../../utils/efficiency.js';
import { plannedSkillOf, ratedSkillOf, skillingRates } from './skilling-adapter.js';

const STORE = 'settings';
export const INPUTS_KEY_BASE = 'roadmapInputs';
export const inputsKey = (characterId) => `${INPUTS_KEY_BASE}_${characterId}`;
export const DEFAULT_HORIZON_DAYS = 30;
/** Skills a plan shares the day between */
export const MAX_SKILLS = 3;
/** Days of net worth history the other income is read from, and the fewest that say anything */
export const HISTORY_DAYS = 14;
export const MIN_HISTORY_DAYS = 5;

const DAY_MS = 86_400_000;
const FIELDS = ['horizonDays', 'shares', 'otherIncomePerDay'];

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const stampOf = (field) => (Number.isFinite(field?.at) ? field.at : -1);

/** A record with nothing chosen */
export function emptyInputs(characterId) {
    return {
        v: 1,
        characterId,
        horizonDays: { value: null, at: 0 },
        shares: { value: null, at: 0 },
        otherIncomePerDay: { value: null, at: 0 },
        excluded: {},
    };
}

/**
 * Two copies of the record combined: each field from whichever set it later, the excluded pieces together. A tie goes
 * to `incoming`, except that a piece one copy excludes stays excluded. Keys only a newer build knows are kept.
 * @param {*} local
 * @param {*} incoming
 * @returns {Object}
 */
export function mergeRoadmapInputs(local, incoming) {
    if (!isRecord(local)) return incoming;
    if (!isRecord(incoming)) return local;
    const out = { ...local, ...incoming };
    out.v = Math.max(local.v || 1, incoming.v || 1);
    for (const name of FIELDS) {
        const later = stampOf(local[name]) > stampOf(incoming[name]) ? local[name] : incoming[name];
        const field = later ?? local[name];
        if (field !== undefined) out[name] = field;
    }
    const excluded = { ...(isRecord(local.excluded) ? local.excluded : {}) };
    for (const [id, theirs] of Object.entries(isRecord(incoming.excluded) ? incoming.excluded : {})) {
        const mine = excluded[id];
        const newer = stampOf(theirs) > stampOf(mine) || (stampOf(theirs) === stampOf(mine) && theirs?.x === true);
        if (!mine || newer) excluded[id] = theirs;
    }
    out.excluded = excluded;
    return out;
}

// Readers read storage on each use and writers go through `storage.update`, so a pull may land under a running page
registerSyncMerge({
    store: STORE,
    base: INPUTS_KEY_BASE,
    merge: mergeRoadmapInputs,
    liveSafe: true,
    label: 'Roadmap inputs',
});

/**
 * Whether a stored value may be read and written over for this character. A damaged `excluded` refuses the whole
 * record: writing over it would empty the list.
 */
const usable = (value, characterId) =>
    isRecord(value) &&
    (value.excluded === undefined || isRecord(value.excluded)) &&
    (value.characterId == null || String(value.characterId) === String(characterId));

/** A stored record with every field this build reads in place; unknown keys are kept */
function filled(value, characterId) {
    const base = emptyInputs(characterId);
    const out = { ...base, ...value, characterId };
    for (const name of FIELDS) if (!isRecord(out[name])) out[name] = base[name];
    if (!isRecord(out.excluded)) out.excluded = {};
    return out;
}

/**
 * The saved inputs of one character.
 * @param {number} characterId
 * @returns {Promise<Object|null>} Defaults when nothing is stored; null when the record could not be read or is not
 *   this character's, which must not pass for "nothing excluded"
 */
export async function loadRoadmapInputs(characterId) {
    if (characterId == null) return null;
    const read = await storage.tryGet(inputsKey(characterId), STORE);
    if (!read) return null;
    if (!read.found) return emptyInputs(characterId);
    return usable(read.value, characterId) ? filled(read.value, characterId) : null;
}

/**
 * Change the saved inputs, in one transaction on what is stored now.
 * @param {number} characterId
 * @param {Object} changes - Fields left out are not touched
 * @param {number|null} [changes.horizonDays]
 * @param {Object<string, number>|null} [changes.shares] - Null goes back to the queue's
 * @param {number|null} [changes.otherIncomePerDay] - Null goes back to the history's
 * @param {string[]} [changes.exclude] - Purchase ids not to suggest
 * @param {string[]} [changes.include] - Purchase ids to suggest again
 * @param {number} [now]
 * @returns {Promise<Object|null>} What is stored now; null when nothing was written
 */
export async function saveRoadmapInputs(characterId, changes, now = Date.now()) {
    if (characterId == null) return null;
    let refused = false;
    const result = await storage.update(
        inputsKey(characterId),
        (current) => {
            if (current != null && !usable(current, characterId)) {
                refused = true;
                return undefined;
            }
            const next = filled(current ?? {}, characterId);
            // Later than what it replaces even on a device whose clock is behind the one that wrote it
            const after = (previous) => Math.max(now, stampOf(previous) + 1);
            for (const name of FIELDS) {
                if (changes[name] === undefined) continue;
                next[name] = { value: changes[name], at: after(next[name]) };
            }
            const excluded = { ...next.excluded };
            for (const id of changes.include || []) excluded[id] = { x: false, at: after(excluded[id]) };
            for (const id of changes.exclude || []) excluded[id] = { x: true, at: after(excluded[id]) };
            next.excluded = excluded;
            return next;
        },
        STORE
    );
    return refused || !result?.written ? null : result.value;
}

/** @returns {Set<string>} The purchase ids not to suggest */
export function excludedIds(inputs) {
    return new Set(
        Object.entries(inputs?.excluded || {})
            .filter(([, row]) => row?.x === true)
            .map(([id]) => id)
    );
}

/**
 * The purchases less the excluded ones, and less whatever can only be bought after one of them.
 * @param {Array<{id: string, after: string|null}>} purchases
 * @param {Set<string>} excluded
 * @returns {Array<Object>}
 */
export function applyExclusions(purchases, excluded) {
    const gone = new Set(excluded);
    let grew = true;
    while (grew) {
        grew = false;
        for (const { id, after } of purchases) {
            if (after && gone.has(after) && !gone.has(id)) {
                gone.add(id);
                grew = true;
            }
        }
    }
    return purchases.filter((purchase) => !gone.has(purchase.id));
}

// --- The schedule --------------------------------------------------------------------------------------------------

const unfinished = (actions) => (actions || []).filter((row) => row && !row.isDone).sort(compareActionQueueOrder);

const actionTypeOf = (action) => dataManager.getInitClientData()?.actionDetailMap?.[action.actionHrid]?.type;

/** Seconds one count of a queued action takes: efficiency repeats use up counts too */
function secondsPerCount(action) {
    const details = dataManager.getInitClientData()?.actionDetailMap?.[action.actionHrid];
    if (!details?.baseTimeCost) return null;
    const { actionTime, efficiencyMultiplier } = getActionEfficiencyContext(details, {});
    const seconds = actionTime / efficiencyMultiplier;
    return seconds > 0 ? seconds : null;
}

/**
 * The share of the next 24 hours the queue gives each gathering or production skill. Time the queue spends on anything
 * else (combat, alchemy, enhancing) is nobody's, so the shares add up to 1 at most. The planner names the ones it
 * does not plan.
 *
 * A counted action of anything else takes no time here: how long a fight or an enhancing run lasts is not worked out.
 *
 * @param {Array<Object>} actions - The queue, any order
 * @param {(action: Object) => number|null} [timeOf] - Seconds one count takes
 * @returns {Object<string, number>} By action type, of the planned skills the largest {@link MAX_SKILLS}
 */
export function sharesFromQueue(actions, timeOf = secondsPerCount) {
    let left = 24 * 3600;
    const seconds = new Map();
    for (const action of unfinished(actions)) {
        if (left <= 0) break;
        const actionType = actionTypeOf(action);
        const timed = ratedSkillOf(actionType);
        let takes = left;
        if (action.hasMaxCount) {
            const each = timed ? timeOf(action) : null;
            const count = Math.max(0, (action.maxCount || 0) - (action.currentCount || 0));
            takes = each ? Math.min(left, count * each) : 0;
        }
        if (timed && takes > 0) seconds.set(actionType, (seconds.get(actionType) || 0) + takes);
        left -= takes;
    }
    const longest = [...seconds].sort((a, b) => b[1] - a[1]);
    const planned = longest.filter(([actionType]) => plannedSkillOf(actionType)).slice(0, MAX_SKILLS);
    return Object.fromEntries(
        longest
            .filter((row) => planned.includes(row) || !plannedSkillOf(row[0]))
            .map(([actionType, time]) => [actionType, time / (24 * 3600)])
    );
}

/** The player's own shares, held to gathering and production, three of them and one day; null when they name none */
function pickedShares(value) {
    if (!isRecord(value)) return null;
    const rows = Object.entries(value)
        .filter(([actionType, share]) => ratedSkillOf(actionType) && Number.isFinite(share) && share > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_SKILLS);
    const total = rows.reduce((sum, [, share]) => sum + share, 0);
    if (!rows.length) return null;
    return Object.fromEntries(rows.map(([actionType, share]) => [actionType, share / Math.max(1, total)]));
}

// --- Other income --------------------------------------------------------------------------------------------------

/**
 * What the planned skills of the schedule earn a day as the account is now: the queued action of each skill, or when
 * none of that skill is queued the best-paying one the plan would take, whose sales are held to what the market takes.
 * Net worth counts what lies unsold, so a queued action is taken at all it makes.
 * @param {AccountState} state - With its schedule set
 * @param {Array<Object>} actions - The queue
 * @returns {number|null} Null when the rate of any scheduled skill is not known, which must not count as 0
 */
export function skillEarningsPerDay(state, actions) {
    const [sharedPrices, limited] = [{}, {}];
    const queue = unfinished(actions);
    let total = 0;
    for (const [actionType, share] of Object.entries(state.schedule?.shares || {})) {
        if (!(share > 0) || !plannedSkillOf(actionType)) continue;
        const queued = queue.find((action) => actionTypeOf(action) === actionType);
        let rate =
            queued &&
            skillingRates(state, actionType, { sharedPrices }).find((row) => row.actionHrid === queued.actionHrid);
        if (!rate) {
            const rates = skillingRates(state, actionType, { sharedPrices: limited, limitSales: true });
            const known = rates.filter((row) => row.known);
            const unread = (row) => !row.known && (row.unpriced?.length || !row.unsold?.length);
            if (!known.length || rates.some(unread)) return null;
            rate = known.reduce((best, row) => (row.goldPerHour > best.goldPerHour ? row : best));
        }
        if (!rate.known) return null;
        total += rate.goldPerHour * (state.schedule.hoursPerDay ?? 24) * share;
    }
    return total;
}

/** The value a part of the way through a sorted list */
function quantile(sorted, part) {
    const at = (sorted.length - 1) * part;
    const low = Math.floor(at);
    return sorted[low] + (sorted[Math.ceil(at)] - sorted[low]) * (at - low);
}

/**
 * What else comes in a day: the average daily growth of net worth over the last 14 days, less what the scheduled
 * skills earn, with the middle half of the daily changes as its range.
 *
 * The skills are taken at today's rate, gear and schedule. So it reads wrong when those changed inside the two weeks
 * (a better tool or a new skill takes off too much, and hides income), when picked shares are not what the queue has
 * been running (the wrong skills are taken off), when prices or the pricing source moved (stock revalued counts as
 * income), and after large spending or gifts. Never below 0: a shrinking account is not negative income.
 *
 * @param {Array<{t: number, total: number}>|null} points - Net worth as recorded, before market tax, with the steps
 *   setting changes caused taken out (`networthHistory.getGrowthHistory()`)
 * @param {Object} options
 * @param {number|null} options.earningsPerDay - From {@link skillEarningsPerDay}
 * @param {number} options.now
 * @returns {{value: number, low: number, high: number, from: 'history'|'none',
 *   why?: 'short-history'|'unpriced'}}
 */
export function otherIncomeFromHistory(points, { earningsPerDay, now }) {
    const none = (why) => ({ value: 0, low: 0, high: 0, from: 'none', why });

    const closes = new Map();
    for (const point of points || []) {
        if (!Number.isFinite(point?.t) || !Number.isFinite(point.total)) continue;
        if (point.t < now - HISTORY_DAYS * DAY_MS || point.t > now) continue;
        const day = Math.floor(point.t / DAY_MS);
        if (!closes.has(day) || closes.get(day).t <= point.t) closes.set(day, point);
    }
    const daily = [...closes.values()].sort((a, b) => a.t - b.t);
    if (daily.length < MIN_HISTORY_DAYS) return none('short-history');
    if (!Number.isFinite(earningsPerDay)) return none('unpriced');

    const changes = [];
    for (let i = 1; i < daily.length; i++) {
        // Two closes a few minutes apart across midnight would scale a small move up to a whole day
        const days = Math.max(0.5, (daily[i].t - daily[i - 1].t) / DAY_MS);
        changes.push((daily[i].total - daily[i - 1].total) / days - earningsPerDay);
    }
    changes.sort((a, b) => a - b);
    const span = Math.max(1, (daily.at(-1).t - daily[0].t) / DAY_MS);
    const value = Math.max(0, (daily.at(-1).total - daily[0].total) / span - earningsPerDay);
    return {
        value,
        low: Math.max(0, Math.min(value, quantile(changes, 0.25))),
        high: Math.max(value, quantile(changes, 0.75)),
        from: 'history',
    };
}

// --- Putting them together -----------------------------------------------------------------------------------------

/**
 * The state with its schedule and other income set, and what else the planner is told.
 *
 * @param {AccountState} state - Not changed
 * @param {Object} inputs - From {@link loadRoadmapInputs}
 * @param {Object} [context]
 * @param {Array<Object>} [context.actions] - The queue; the live one when left out
 * @param {Array<{t: number, total: number}>|null} [context.points] - See {@link otherIncomeFromHistory}; only for
 *   this character
 * @param {number} [context.now]
 * @returns {{state: AccountState, horizonHours: number, excluded: Set<string>, sharesFrom: 'picked'|'queue',
 *   incomeWhy: string|null}}
 */
export function planInputs(state, inputs, { actions, points = null, now = Date.now() } = {}) {
    const queue = actions ?? dataManager.getCurrentActions();
    const picked = pickedShares(inputs.shares?.value);
    const schedule = { hoursPerDay: 24, shares: picked ?? sharesFromQueue(queue) };
    const scheduled = { ...state, schedule };

    const typed = inputs.otherIncomePerDay?.value;
    let income;
    if (Number.isFinite(typed)) {
        income = { value: typed, low: typed, high: typed, from: 'typed' };
    } else {
        income = otherIncomeFromHistory(points, { earningsPerDay: skillEarningsPerDay(scheduled, queue), now });
    }
    const { why = null, ...otherIncomePerDay } = income;

    const days = inputs.horizonDays?.value;
    return {
        state: { ...scheduled, otherIncomePerDay },
        horizonHours: (days > 0 ? days : DEFAULT_HORIZON_DAYS) * 24,
        excluded: excludedIds(inputs),
        sharesFrom: picked ? 'picked' : 'queue',
        incomeWhy: why,
    };
}
