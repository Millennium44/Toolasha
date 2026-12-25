/**
 * Repair tool for per-character data that was adopted by the wrong character.
 *
 * The adopt-once migration moves legacy global values under the scoped key of
 * the first eligible character to log in. When that character was the wrong
 * one (a test character, an alt), the data is not lost — it sits under that
 * character's keys. This moves every adopt-class base from one character id to
 * another, skipping keys the destination already owns.
 *
 * Console use: `Toolasha.debug.moveScopedData('<fromId>', '<toId>')`, with
 * `{ dryRun: true }` to list the moves without making them.
 */
import { serverNow } from '../core/server-clock.js';
import storage from '../core/storage.js';
import { marksAfterRestore } from './session-marks.js';

/**
 * Every base that migrates with 'adopt' semantics, by object store.
 *
 * Deliberately excludes genuinely per-character history (networth, XP, loot
 * log, alchemy sessions) — those were recorded under their own character and
 * moving them would falsify the record.
 */
export const ADOPTED_BASES = {
    settings: [
        'watchlist',
        'equipmentSavings',
        'housesUntracked',
        'alchemyItemPins',
        'inventorySort',
        'consumablesSettings',
        'philoCalculatorSettings',
        'mooketWatchlist',
        'treasureTally',
        'treasureSettings',
        'labyrinthRoomLogs',
        'dungeonTracker_uiState',
        'taskEstimateMode',
        'taskIconFilters',
        'taskCapProtection',
        'taskCapCoinThreshold',
        'taskCapCowbellThreshold',
        'panelOpenState',
        'overlayPanel',
        // The v2 layout record, which is what a current build actually reads —
        // `overlay-panel.js` adopt-migrates both keys, and listing only the
        // pre-v2 one meant the restore-after-decision trap above was
        // unrepairable for the layout every live build stores
        'overlayPanelV2',
        'combatSimUpgradeModes',
        'combatSimTriggerChoices',
        'enhancementTracker_sessions',
        'enhancementTracker_currentSession',
        'labSimUpgradeMode',
        'labSimUpgradeDimensions',
        'labSimUpgradeScope',
        'labSimSkillingLoadouts',
        'labSimComparisonRuns',
        'labSimComparisonBaseline',
        'goalPlannerGoals',
        'goalPlannerSnapshot',
    ],
    combatStats: ['combatSessionHistory'],
    rerollSpending: ['taskRerollData', 'taskRerollHistory'],
    marketListings: ['marketListingTimestamps'],
    combatExport: ['allZonesSnapshot'],
};

/**
 * Bases that travel with another, by object store: `{store: {primary: companion}}`.
 *
 * The enhancement sessions' tombstones are the deletion metadata of that
 * sessions map and mean nothing apart from it, so they are moved or claimed
 * with it — and left alone when the sessions are (a destination conflict),
 * never moved by themselves. Not listed in {@link ADOPTED_BASES}, so no loop
 * visits them twice.
 */
export const COMPANION_BASES = {
    settings: { enhancementTracker_sessions: 'enhancementTracker_sessionTombstones' },
};

/** Bases whose bare and scoped arrays are merged (deduped by id) rather than overwritten. */
const MERGE_BASES = new Set(['marketListingTimestamps']);

/**
 * Read a key, saying when it could not be read.
 *
 * `storage.get` answers null for both "absent" and "unreadable", and an unreadable destination taken for an
 * empty one is written over.
 * @param {string} key - Storage key
 * @param {string} storeName - Object store
 * @returns {Promise<{ok: boolean, value: *}>} `ok` false when the read could not be made; `value` null when absent
 */
async function readKey(key, storeName) {
    const read = await storage.tryGet(key, storeName);
    return read ? { ok: true, value: read.found ? read.value : null } : { ok: false, value: null };
}

/**
 * Write a value under a new key and delete the old one, only once the write has landed.
 *
 * `storage.set` answers false for a refused write (a full disk, a lost connection) rather than throwing, and a
 * delete after one would remove the only copy.
 * @param {string} fromKey - Key to delete afterwards
 * @param {string} toKey - Key to write
 * @param {*} value - What to write
 * @param {string} storeName - Object store
 * @returns {Promise<boolean>} False when nothing was written and the source was left in place
 */
async function relocate(fromKey, toKey, value, storeName) {
    if ((await storage.set(toKey, value, storeName, true)) === false) return false;
    await storage.delete(fromKey, storeName);
    return true;
}

/**
 * Return a key to what it held before a write that has to be undone.
 * @param {string} key - Key written
 * @param {*} before - What it held, or null for nothing
 * @param {string} storeName - Store
 */
async function putBack(key, before, storeName) {
    if (before === null) await storage.delete(key, storeName);
    else await storage.set(key, before, storeName, true);
}

/**
 * Tombstones less the ones that name a session in a map.
 * @param {*} graves - Tombstones by id, or null
 * @param {*} sessions - Sessions by id
 * @returns {*} `graves` itself when none is dropped
 */
function gravesWithout(graves, sessions) {
    if (!graves || typeof graves !== 'object' || !sessions || typeof sessions !== 'object') return graves;
    const kept = Object.fromEntries(Object.entries(graves).filter(([id]) => !Object.hasOwn(sessions, id)));
    return Object.keys(kept).length === Object.keys(graves).length ? graves : kept;
}

/**
 * Force-complete adoption: hand every bare legacy value to one character,
 * OVERWRITING that character's scoped copy.
 *
 * This exists for the restore-after-decision trap: a backup restore brings
 * the bare legacy keys back, but stale (often empty) scoped keys written
 * during the broken period shadow them — `readScoped` prefers a scoped value
 * that exists, so adoption never re-fires. Overwriting is the point here;
 * use {@link moveScopedData} when the destination's data must be preserved.
 *
 * @param {string} toId - Character id that inherits every bare legacy value
 * @param {{dryRun?: boolean}} [options] - dryRun lists claims without acting
 * @returns {Promise<{claimed: string[], failed: string[]}>} Store-qualified keys claimed, and those left where
 *   they were because a read or write did not work
 */
export async function claimLegacyData(toId, options = {}) {
    const { dryRun = false } = options;
    const claimed = [];
    const failed = [];

    if (!toId) {
        throw new Error('[ScopedDataRepair] claimLegacyData needs a character id');
    }

    for (const [storeName, bases] of Object.entries(ADOPTED_BASES)) {
        for (const base of bases) {
            const read = await readKey(base, storeName);
            if (!read.ok) {
                failed.push(`${storeName}:${base}`);
                continue;
            }
            const bare = read.value;
            if (bare === null) continue;

            let value = bare;
            if (MERGE_BASES.has(base)) {
                const scoped = await readKey(`${base}_${toId}`, storeName);
                if (!scoped.ok) {
                    failed.push(`${storeName}:${base}`);
                    continue;
                }
                if (Array.isArray(bare) && Array.isArray(scoped.value)) {
                    const seen = new Set(bare.map((entry) => entry?.id));
                    value = bare.concat(scoped.value.filter((entry) => entry && !seen.has(entry.id)));
                }
            }

            // The companion goes first and the bare keys go last, so whatever fails, a rerun finds the pair whole
            const companion = COMPANION_BASES[storeName]?.[base];
            const companionTo = `${companion}_${toId}`;
            const bareCompanion = companion ? await readKey(companion, storeName) : { ok: true, value: null };
            const graves = companion ? await readKey(companionTo, storeName) : { ok: true, value: null };
            if (!bareCompanion.ok || !graves.ok) {
                failed.push(`${storeName}:${base}`, `${storeName}:${companion}`);
                continue;
            }
            // No bare tombstones came with the backup: the destination's own stay in place and would keep
            // hiding a restored session it had deleted. Drop only the ids the restored map holds.
            // Bare ones that did come are the deletions kept, but the destination's are read too: a session it had
            // deleted is marked as put back, or the next sync would delete it again.
            const newGraves =
                bareCompanion.value === null
                    ? gravesWithout(graves.value, value)
                    : graves.value === null
                      ? bareCompanion.value
                      : marksAfterRestore(bareCompanion.value, graves.value, value ?? {}, serverNow());

            if (!dryRun) {
                if (
                    newGraves !== graves.value &&
                    (await storage.set(companionTo, newGraves, storeName, true)) === false
                ) {
                    failed.push(`${storeName}:${base}`, `${storeName}:${companion}`);
                    continue;
                }
                if (!(await relocate(base, `${base}_${toId}`, value, storeName))) {
                    // The destination keeps its old sessions, so it keeps the deletions that go with them
                    if (newGraves !== graves.value) await putBack(companionTo, graves.value, storeName);
                    failed.push(`${storeName}:${base}`);
                    continue;
                }
                if (bareCompanion.value !== null) await storage.delete(companion, storeName);
            }
            claimed.push(`${storeName}:${base}`);
            if (bareCompanion.value !== null) claimed.push(`${storeName}:${companion}`);
        }
    }

    const verb = dryRun ? 'would claim' : 'claimed';
    console.log(`[ScopedDataRepair] ${verb} ${claimed.length} legacy keys for ${toId}${failedNote(failed)}`, {
        claimed,
        failed,
    });
    return { claimed, failed };
}

/**
 * @param {string[]} failed - Keys that could not be read or written
 * @returns {string} A note for the log line, empty when nothing failed
 */
function failedNote(failed) {
    return failed.length ? `; ${failed.length} could not be read or written and were left in place, run it again` : '';
}

/**
 * Move every adopt-class scoped value from one character to another.
 *
 * A key is moved only when the source has it and the destination does not —
 * a destination value means that character has its own state, and clobbering
 * it would repeat the original accident in the other direction.
 *
 * @param {string} fromId - Character id currently holding the data
 * @param {string} toId - Character id that should hold it
 * @param {{dryRun?: boolean}} [options] - dryRun lists moves without acting
 * @returns {Promise<{moved: string[], skipped: string[], failed: string[], missing: number}>}
 *   Store-qualified keys moved, skipped-for-conflict and left in place because a
 *   read or write did not work, and how many bases had nothing to move
 */
export async function moveScopedData(fromId, toId, options = {}) {
    const { dryRun = false } = options;
    const moved = [];
    const skipped = [];
    const failed = [];
    let missing = 0;

    if (!fromId || !toId || fromId === toId) {
        throw new Error('[ScopedDataRepair] moveScopedData needs two different character ids');
    }

    for (const [storeName, bases] of Object.entries(ADOPTED_BASES)) {
        for (const base of bases) {
            const fromKey = `${base}_${fromId}`;
            const toKey = `${base}_${toId}`;
            const { ok, value } = await readKey(fromKey, storeName);
            if (ok && value === null) {
                missing += 1;
                continue;
            }
            const existing = ok ? await readKey(toKey, storeName) : null;
            if (!existing?.ok) {
                failed.push(`${storeName}:${fromKey}`);
                continue;
            }
            if (existing.value !== null) {
                skipped.push(`${storeName}:${fromKey}`);
                continue;
            }
            // Companion first and sources last, as in `claimLegacyData`
            const companion = COMPANION_BASES[storeName]?.[base];
            const companionFrom = `${companion}_${fromId}`;
            const companionTo = `${companion}_${toId}`;
            const graves = companion ? await readKey(companionFrom, storeName) : { ok: true, value: null };
            const heldGraves = companion ? await readKey(companionTo, storeName) : { ok: true, value: null };
            if (
                !graves.ok ||
                !heldGraves.ok ||
                (!dryRun &&
                    graves.value !== null &&
                    (await storage.set(companionTo, graves.value, storeName, true)) === false)
            ) {
                failed.push(`${storeName}:${fromKey}`, `${storeName}:${companionFrom}`);
                continue;
            }
            if (!dryRun && !(await relocate(fromKey, toKey, value, storeName))) {
                if (graves.value !== null) await putBack(companionTo, heldGraves.value, storeName);
                failed.push(`${storeName}:${fromKey}`);
                continue;
            }
            moved.push(`${storeName}:${fromKey} → ${toKey}`);
            if (graves.value !== null) {
                if (!dryRun) await storage.delete(companionFrom, storeName);
                moved.push(`${storeName}:${companionFrom} → ${companionTo}`);
            }
        }
    }

    const verb = dryRun ? 'would move' : 'moved';
    console.log(
        `[ScopedDataRepair] ${verb} ${moved.length} keys from ${fromId} to ${toId}` +
            (skipped.length ? `; skipped ${skipped.length} (destination already has data)` : '') +
            failedNote(failed),
        { moved, skipped, failed }
    );
    return { moved, skipped, failed, missing };
}
