/**
 * Where the planner's goals live.
 *
 * Goals are per character and nothing else would do: "Enhancing 110" means a
 * different amount of work to the main than to the iron cow, and a shared list
 * would show each of them the other's ambitions. Every key goes through
 * {@link characterKey}'s helpers rather than being written bare, which is the
 * one thing that keeps that true.
 *
 * The *plans* are cached rather than stored in the sense that matters: a plan
 * is a function of goals and the market, and both move. The snapshot exists so
 * the panel has something to draw the instant it opens, and is replaced the
 * moment a refresh finishes. Nothing is ever read back as fact — the progress
 * you see after a reload is recomputed against the character as they are now.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { characterKey, readScoped, writeScoped } from '../../utils/character-key.js';
import { pruneTombstones, stampAfter, tombstoneStamp, unionTombstones } from '../../utils/deletion-tombstones.js';
import { createCuratedRecord } from '../../utils/persisted-record.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { normalizeGoal } from './goal-planner.js';

/** Unscoped key for the goal list; the real key carries the character id */
export const GOALS_KEY = 'goalPlannerGoals';
/** Unscoped key for the last computed plans */
export const SNAPSHOT_KEY = 'goalPlannerSnapshot';
/** Unscoped key for the combat loadout the all-zones run is judged against */
export const COMBAT_GEAR_KEY = 'goalPlannerCombatGear';

/**
 * Goals a player can add before {@link addGoal} refuses another. A goal is about 115 bytes, so a full list
 * is some 12 KB. Pure planning is cheap (a skill goal measured about 0.03 ms warm in
 * `goal-planner.bench.test.js`) but it is not the whole of a replan: with inventory reservations on, every
 * goal also writes a reservation, one after another, and that is what a long list pays for. The bound only
 * stops a *new* goal: nothing that already exists is ever cut to it (see {@link mergeGoalLists}).
 */
export const MAX_GOALS = 100;

/** Most goal removals the list remembers (see `utils/deletion-tombstones.js`) */
export const MAX_GOAL_TOMBSTONES = 200;

/**
 * Whether a list element is a removed goal's tombstone, `{id, removedAt}`, rather than a goal. It has no
 * `type`, so `normalizeGoal` (in this build and every older one) drops it from what is shown.
 * @param {*} element - A stored list element
 * @returns {boolean} True for a tombstone
 */
export function isGoalTombstone(element) {
    return (
        Boolean(element) &&
        typeof element === 'object' &&
        element.type === undefined &&
        tombstoneStamp(element.removedAt) !== null
    );
}

/**
 * Two devices' goal lists as one.
 *
 * The list is authored a goal at a time, and a whole-key sync write is the
 * data-loss case: a goal added on the phone this morning and one added on the
 * desktop this afternoon are two goals, and writing the key whole leaves
 * whichever list the payload happened to carry. So the union by goal id, which
 * is the same identity {@link goalsRecord}'s own fold (`unionKeepingGoals`) uses for two
 * tabs on one machine.
 *
 * A goal is written once and never edited — `addGoal` and `removeGoal` are the
 * whole of the mutation, and `createdAt` is stamped at creation and never
 * moved — so two copies of one id are the same goal, not two versions of it.
 * The rule is stated anyway, because it is what an id collision *would* mean:
 * the later `createdAt` wins, and a tie or a missing stamp resolves to the
 * incoming copy on the registry's `(local, incoming)` convention.
 *
 * **A removal is a tombstone.** {@link removeGoal} leaves `{id, removedAt}` in
 * the list. Without it the union put a removed goal back, with one device: every
 * push folds this device's list with its own earlier upload, which still has the
 * goal. A tombstone takes out a goal of its id whose `createdAt` is earlier (or
 * missing); a tie goes to the goal. A goal added again is a new id, so the only
 * goal a tombstone meets later than itself is one a backup restore re-stamped
 * (`utils/restored-curated-records.js`): the restore is newer than the removal.
 * A list holding a goal and that goal's own tombstone was written by an older
 * build that put it back: the goal stands. Tombstones are held
 * to {@link MAX_GOAL_TOMBSTONES} and an age window by their own stamps, so the
 * fold reads no clock and `merge(L, L)` is `L`. An older build drops tombstones it
 * reads and unions a removed goal back, as it always did.
 *
 * **The union is not cut to {@link MAX_GOALS}.** Each device's list is bounded
 * by `addGoal`, but two full lists are two hundred goals somebody asked for,
 * and cutting the union kept the oldest and wrote the cut list over the store,
 * so the newest goals of both devices were gone for good. The bound stops a new
 * goal being added; it does not delete goals that exist. The list can only be
 * as long as the devices' lists together, and removing one is a click.
 *
 * @param {Array<Object>|*} local - This device's goals
 * @param {Array<Object>|*} incoming - The downloaded goals
 * @returns {Array<Object>} The union, oldest first, then the tombstones, oldest first
 */
export function mergeGoalLists(local, incoming) {
    const listOf = (side) => (Array.isArray(side) ? side : []);
    // A side's own tombstones, less any for a goal it still holds (an older build put that back)
    const ownTombstones = (side) => {
        const own = {};
        for (const element of listOf(side))
            if (isGoalTombstone(element) && element.id) own[element.id] = element.removedAt;
        for (const element of listOf(side)) if (!isGoalTombstone(element) && element?.id) delete own[element.id];
        return own;
    };
    const byId = new Map();
    for (const goal of listOf(local)) {
        if (goal?.id && !isGoalTombstone(goal)) byId.set(goal.id, goal);
    }
    for (const goal of listOf(incoming)) {
        if (!goal?.id || isGoalTombstone(goal)) continue;
        const held = byId.get(goal.id);
        const mine = Number(held?.createdAt);
        const theirs = Number(goal?.createdAt);
        const keepMine = held && Number.isFinite(mine) && (!Number.isFinite(theirs) || mine > theirs);
        byId.set(goal.id, keepMine ? held : goal);
    }

    // A tombstone a later goal outdates is dropped before the bound, so it cannot push out one that stands
    const stamp = (goal) => (Number.isFinite(Number(goal?.createdAt)) ? Number(goal.createdAt) : 0);
    const standing = unionTombstones(ownTombstones(local), ownTombstones(incoming));
    for (const [id, at] of Object.entries(standing)) {
        if (byId.has(id) && !(at > stamp(byId.get(id)))) delete standing[id];
    }
    const tombstones = pruneTombstones(standing, { cap: MAX_GOAL_TOMBSTONES });
    for (const id of Object.keys(tombstones)) byId.delete(id);

    // Sorted by the stamp rather than by which side the goal arrived on, so the
    // two merge directions give the same list in the same order; a tie by id,
    // for the same reason.
    //
    // A goal written before `createdAt` existed sorts as the oldest there is,
    // which is what it is.
    const byIdOrder = (a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
    const goals = [...byId.values()].sort((a, b) => stamp(a) - stamp(b) || byIdOrder(a, b));
    const graves = Object.entries(tombstones)
        .map(([id, removedAt]) => ({ id, removedAt }))
        .sort((a, b) => a.removedAt - b.removedAt || byIdOrder(a, b));
    return [...goals, ...graves];
}

/*
 * Registered so a cross-device sync PULL combines the goal list instead of
 * overwriting it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: 'settings',
    // `goalPlannerGoals` and `goalPlannerGoals_<charId>`. The sibling keys
    // (`goalPlannerSnapshot`, `goalPlannerCombatGear`) are caches and derived
    // state, are written whole by the feature itself, and do not start with
    // this base's own underscore — so they stay out of this registration.
    base: GOALS_KEY,
    merge: mergeGoalLists,
    label: 'Goal planner goals',
});

/**
 * The record's own fold, for a save before the list has been read back or after a write failed: the union by
 * goal id, memory's copy winning, as `mergeById` was, except that a tombstone in memory never replaces a goal
 * that is stored. That fold is the one that must not delete (its view may be behind what is stored), and before
 * tombstones a removal it carried simply waited for the next load; it still does. A goal beside its own
 * tombstone stands, so the tombstone is dropped with it.
 * @param {Array<Object>|*} stored - The list as stored
 * @param {Array<Object>|*} memory - The list as held
 * @returns {Array<Object>} The union
 */
function unionKeepingGoals(stored, memory) {
    const byId = new Map();
    for (const entry of Array.isArray(stored) ? stored : []) {
        if (entry?.id) byId.set(entry.id, entry);
    }
    for (const entry of Array.isArray(memory) ? memory : []) {
        if (!entry?.id) continue;
        const held = byId.get(entry.id);
        if (isGoalTombstone(entry) && held && !isGoalTombstone(held)) continue;
        byId.set(entry.id, entry);
    }
    return [...byId.values()];
}

/**
 * The goal list as stored, per character.
 *
 * Goals are authored, so this is a curated record: a read that cannot be made
 * leaves the list in hand rather than blanking it — the accident this guards
 * against is `addGoal` reading nothing, appending one goal and writing a list
 * of one over the list of twenty — and no write goes out over a store that
 * could not be read first. Before the list has been read back a save folds the
 * stored list under memory by goal id; once it has, what is in memory is the
 * list and a removal sticks.
 *
 * 'discard' rather than 'adopt': there is no legacy global list to inherit,
 * and if one ever appears it belongs to whoever wrote it.
 */
const goalsRecord = createCuratedRecord({
    base: GOALS_KEY,
    store: 'settings',
    empty: () => [],
    merge: unionKeepingGoals,
    // A stored goal with no id gets a fresh one every time it is read (see normalizeGoal), so its held copy
    // never equals it: drop it from the fold, as mergeById did, rather than write it beside that copy
    threeWay: { idOf: (goal) => goal?.id, keepUnidentified: false },
    migrate: 'discard',
    label: 'GoalPlanner',
});

/** Ids of goals held in memory whose save failed, so pressing Add again cannot pass them off as saved */
const unsavedGoalIds = new Set();

/** Whose goals the record holds, so a switch never shows one character the other's */
let goalsOwner = null;

/**
 * Point the record at the character logged in now: a different one forgets
 * the list in hand (without writing), so nothing of theirs is folded into
 * this one's.
 * @returns {void}
 */
function claimGoals() {
    const who = dataManager.getCurrentCharacterId() || null;
    if (who === goalsOwner) return;
    goalsRecord.reset();
    unsavedGoalIds.clear();
    goalsOwner = who;
}

/**
 * Test-only: drop the goal list held in memory and forget whose it was.
 *
 * `claimGoals()` only resets the record when the character id changes, which is
 * right in the app but leaves the list standing between tests that all run as
 * the same character — the next `loadGoals()` over an unreadable store then
 * answers with the previous test's goals.
 * @returns {void}
 */
export function _resetGoalsRecord() {
    goalsRecord.reset();
    goalsOwner = null;
    unsavedGoalIds.clear();
}

/**
 * Who the goals, the snapshot and the gear record belong to.
 * @returns {string|null} Character id, or null before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId() || null;
}

/**
 * @param {*} list - Whatever is in the record
 * @returns {Array<Object>} Normalised goals, oldest first
 */
function cleanGoals(list) {
    return (Array.isArray(list) ? list : []).map((goal) => normalizeGoal(goal, { keepUnloaded: true })).filter(Boolean);
}

/**
 * This character's goals.
 *
 * Read back fresh when storage can be read; when it cannot, the list last held
 * for this character stands (empty when there is none) rather than an empty
 * list that the next save would write over the stored one.
 *
 * Anything that no longer normalises — an item removed from the game, a goal
 * written by a newer version — is dropped on read rather than carried around as
 * a row that cannot be planned.
 *
 * @returns {Promise<Array<Object>>} Normalised goals, oldest first
 */
export async function loadGoals() {
    return (await loadGoalsChecked()).goals;
}

/**
 * {@link loadGoals}, saying whether they could be read: an empty list that could not is not "no goals".
 * @returns {Promise<{goals: Array<Object>, readable: boolean}>}
 */
export async function loadGoalsChecked() {
    try {
        claimGoals();
        const owner = currentOwner();
        const previous = goalsRecord.get();
        goalsRecord.set([]);
        const readable = await goalsRecord.load();
        // A switch inside the read overtook it (load() answers false then): `previous` is the departed
        // character's list, and putting it back would let the new character's load fold it into their key
        if (!readable && currentOwner() === owner) goalsRecord.set(previous);
        return { goals: cleanGoals(goalsRecord.get()), readable };
    } catch (error) {
        console.error('[GoalPlanner] Loading goals failed:', error);
        return { goals: [], readable: false };
    }
}

/**
 * Replace this character's goal list. Never cut to {@link MAX_GOALS}: the bound stops a new goal, and a
 * list a sync or a second tab grew past it holds goals somebody asked for.
 * @param {Array<Object>} goals - Goals to keep
 * @returns {Promise<Array<Object>>} What was actually written
 */
export async function saveGoals(goals) {
    return writeGoals(cleanGoals(goals));
}

/**
 * Write a list that may already be over {@link MAX_GOALS}. Two tabs each adding near the cap fold to a
 * longer list, whose every goal somebody asked for; cutting it here would read as removing them.
 * @param {Array<Object>} clean - Normalized goals
 * @returns {Promise<Array<Object>>} What was written
 */
async function writeGoals(clean) {
    return (await writeGoalsChecked(clean)).goals;
}

/**
 * {@link writeGoals}, saying whether the write landed. A failed save keeps the list in memory for the
 * record's next save to retry, but nothing is on disk until one lands.
 *
 * The record holds the removed goals' tombstones beside the goals (see {@link mergeGoalLists}), which
 * `cleanGoals` leaves out of every list a caller sees: they are carried over from the record here, so a
 * save never drops them, and the list is stored as a fold of itself, the form a sync of it with its own
 * earlier upload hands back.
 * @param {Array<Object>} clean - Normalized goals
 * @param {Array<{id: string, removedAt: number}>} [removals] - Tombstones this write adds
 * @returns {Promise<{goals: Array<Object>, saved: boolean}>} What was written, and whether it was saved
 */
async function writeGoalsChecked(clean, removals = []) {
    let saved = false;
    try {
        claimGoals();
        const held = goalsRecord.get();
        const graves = [...(Array.isArray(held) ? held : []).filter(isGoalTombstone), ...removals];
        const stored = [...clean, ...graves];
        goalsRecord.set(mergeGoalLists(stored, stored));
        const saving = goalsRecord.save();
        // The panel draws the added or removed goal only once this answers, so the queued write is sent now
        // rather than after the three-second debounce. Still a queued write: one that fails stays in the queue
        // for the next flush, which an immediate write would not
        storage.flushAll?.({ countFailures: false })?.catch((error) => {
            console.warn('[GoalPlanner] Flushing the goal list failed:', error);
        });
        saved = (await saving) === true;
    } catch (error) {
        console.error('[GoalPlanner] Saving goals failed:', error);
    }
    return { goals: clean, saved };
}

/** @returns {Promise<*>} The pending goal writes, for tests and shutdown */
export function flushGoalWrites() {
    return goalsRecord.flushed();
}

/**
 * Add a goal, ignoring one that is already on the list.
 *
 * "Already on the list" is by content rather than by id, because the second
 * press of Add is a mistake and not a second goal.
 *
 * @param {Object} raw - A goal from the creation form
 * @returns {Promise<Array<Object>>} The new goal list
 */
export async function addGoal(raw) {
    return (await tryAddGoal(raw)).goals;
}

/**
 * {@link addGoal}, saying what happened to the goal.
 *
 * `outcome` is one of: `added`; `duplicate` (the same goal is already on the list); `full` (the list is
 * at {@link MAX_GOALS}, so nothing was written and the caller should say so where the player pressed);
 * `invalid` (the form made no goal); `switched` (the character changed during the read, so nothing was
 * written and the list is the departing character's); `unsaved` (the goal is on the returned list and held in
 * memory, but the save failed, so it is not on disk and the caller should say so).
 *
 * @param {Object} raw - A goal from the creation form
 * @returns {Promise<{goals: Array<Object>, outcome: 'added'|'duplicate'|'full'|'invalid'|'switched'|'unsaved'}>}
 */
export async function tryAddGoal(raw) {
    const goal = normalizeGoal(raw);
    if (!goal) return { goals: await loadGoals(), outcome: 'invalid' };

    // Whose list this is, fixed before the read. `saveGoals` calls
    // `claimGoals()` itself, which points the record at whoever is current
    // *now* — so a switch inside the read would have it write the departing
    // character's list, plus this goal, into the arriving character's record,
    // where `mergeById` folds it into their stored goals as extra goals on
    // a list that was not theirs.
    const owner = currentOwner();
    const goals = await loadGoals();
    if (currentOwner() !== owner) return { goals, outcome: 'switched' };

    const key = (entry) => JSON.stringify({ ...entry, id: null, createdAt: null });
    const twin = goals.find((existing) => key(existing) === key(goal));
    if (twin) {
        // A twin that is only held in memory is not a goal the player has: write the list again, and say so
        // if that fails too, rather than let a second press read as "already there"
        if (!unsavedGoalIds.has(twin.id)) return { goals, outcome: 'duplicate' };
        const retried = await writeGoalsChecked(goals);
        if (retried.saved) unsavedGoalIds.clear();
        return { goals: retried.goals, outcome: retried.saved ? 'added' : 'unsaved' };
    }
    // The cap stops a new goal; it never takes out one already on the list
    if (goals.length >= MAX_GOALS) return { goals, outcome: 'full' };

    const written = await writeGoalsChecked([...goals, goal]);
    if (written.saved) unsavedGoalIds.clear();
    else unsavedGoalIds.add(goal.id);
    return { goals: written.goals, outcome: written.saved ? 'added' : 'unsaved' };
}

/**
 * Drop a goal.
 * @param {string} goalId - The goal's id
 * @returns {Promise<Array<Object>>} The new goal list
 */
export async function removeGoal(goalId) {
    return (await tryRemoveGoal(goalId)).goals;
}

/**
 * {@link removeGoal}, saying whether the removal is on disk.
 * @param {string} goalId - The goal's id
 * @returns {Promise<{goals: Array<Object>, saved: boolean}>} `saved` is false only when the write failed
 */
export async function tryRemoveGoal(goalId) {
    // Same window as addGoal: the read is one character's, the write would be
    // whoever is current when it lands
    const owner = currentOwner();
    const goals = await loadGoals();
    if (currentOwner() !== owner) return { goals, saved: true };

    // A tombstone, so a sync fold with a copy that still has the goal does not put it back
    const removed = goals.find((goal) => goal.id === goalId);
    const removals = removed ? [{ id: goalId, removedAt: stampAfter([removed.createdAt]) }] : [];
    return writeGoalsChecked(
        goals.filter((goal) => goal.id !== goalId),
        removals
    );
}

/**
 * The last plans computed, for drawing before a refresh finishes.
 *
 * Written whole and on purpose: the snapshot is one derived blob, replaced
 * the moment a refresh finishes and never read back as fact, so a plain
 * overwrite is the right write for it.
 * @returns {Promise<{plans: Array<Object>, computedAt: number, pricedAt?: number|null}|null>} The snapshot
 */
export async function loadSnapshot() {
    try {
        const stored = await readScoped(SNAPSHOT_KEY, 'settings', null, { migrate: 'discard' });
        if (!stored || !Array.isArray(stored.plans)) return null;
        return stored;
    } catch (error) {
        console.error('[GoalPlanner] Loading the last plans failed:', error);
        return null;
    }
}

/**
 * Remember the plans just computed.
 *
 * The plans were computed against one character's gold, gear and rates, and the
 * pricing that produced them takes seconds. Pass `expectedOwner` from whoever
 * the caller started planning for and the write is refused rather than filed
 * under whoever is logged in when it finishes.
 *
 * @param {Array<Object>} plans - Plans from `planGoals`
 * @param {string|null} [expectedOwner] - Who these plans are for; omitted skips the check
 * @param {number|null} [pricedAt] - When the market was last read for these plans. Stored apart
 *   from `computedAt`: adding or removing a goal replans against the prices already loaded, so the
 *   save time says nothing about how old the prices are. Omitted leaves it unrecorded (older
 *   snapshots), and a reader falls back to `computedAt`.
 * @returns {Promise<void>}
 */
export async function saveSnapshot(plans, expectedOwner, pricedAt) {
    if (expectedOwner !== undefined && currentOwner() !== expectedOwner) return;
    try {
        const snapshot = { plans: Array.isArray(plans) ? plans : [], computedAt: Date.now() };
        if (pricedAt !== undefined) snapshot.pricedAt = Number.isFinite(pricedAt) ? pricedAt : null;
        await writeScoped(SNAPSHOT_KEY, snapshot);
    } catch (error) {
        console.error('[GoalPlanner] Saving the last plans failed:', error);
    }
}

/**
 * What the combat rates are being judged against.
 *
 * Two things, and they are stored together because neither is worth a key of
 * its own:
 *
 * - `preferred` — which combat loadout the player picked, when they have more
 *   than one and none of them is the default. A choice, so it is remembered.
 * - `baseline` — `{savedAt, signature, name}`: the combat loadout as it stood
 *   when the planner first saw the all-zones run saved at `savedAt`. This is
 *   what "your gear has changed since the run" is measured against, because the
 *   run itself keeps only an opaque digest of the gear it was simulated in and
 *   the function that produced it lives in another bundle.
 *
 * @returns {Promise<{preferred: string|null, baseline: Object|null}>} The record
 */
export async function loadCombatGear() {
    try {
        const stored = await readScoped(COMBAT_GEAR_KEY, 'settings', null, { migrate: 'discard' });
        return asCombatGear(stored);
    } catch (error) {
        console.error('[GoalPlanner] Loading the combat gear record failed:', error);
        return { preferred: null, baseline: null };
    }
}

/**
 * @param {*} stored - The record as stored
 * @returns {{preferred: string|null, baseline: Object|null}} Its two halves, null where unusable
 */
function asCombatGear(stored) {
    return {
        preferred: typeof stored?.preferred === 'string' ? stored.preferred : null,
        baseline: stored?.baseline && Number.isFinite(stored.baseline.savedAt) ? stored.baseline : null,
    };
}

/**
 * Update part of the combat gear record, leaving the rest alone. Nothing is written when the record
 * cannot be read: the half the patch does not name would be lost.
 * @param {Object} patch - `{preferred}` and/or `{baseline}`
 * @returns {Promise<{preferred: string|null, baseline: Object|null}>} The new record
 */
export async function saveCombatGear(patch) {
    const patched = (stored) => ({ ...asCombatGear(stored), ...(patch || {}) });
    try {
        // Keyed now, before any await, so a switch meanwhile cannot file this character's
        // preferred loadout and baseline under the arriving one
        const outcome = await storage.update(characterKey(COMBAT_GEAR_KEY), patched, 'settings');
        if (outcome) return asCombatGear(outcome.value);
        console.warn('[GoalPlanner] The combat gear record was not saved: storage could not read or write it');
    } catch (error) {
        console.error('[GoalPlanner] Saving the combat gear record failed:', error);
    }
    return patched(null);
}

export default {
    GOALS_KEY,
    SNAPSHOT_KEY,
    COMBAT_GEAR_KEY,
    loadGoals,
    saveGoals,
    addGoal,
    tryAddGoal,
    removeGoal,
    tryRemoveGoal,
    loadSnapshot,
    saveSnapshot,
    loadCombatGear,
    saveCombatGear,
};
