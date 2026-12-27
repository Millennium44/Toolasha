/**
 * Upgrade-analysis checkpoint
 *
 * A Combat Sim upgrade analysis can take many minutes, and a reload or a discarded mobile tab used to throw away
 * every candidate it had measured. This keeps the finished candidates of the one analysis in progress (or stopped)
 * per character, so the Upgrade tab can offer to resume it.
 *
 * The failure this is built around is resuming with rows measured for different inputs and showing them as
 * current; starting over is the mild outcome. So a resume is an ordinary Analyze with a row cache: the panel and
 * the live build are read again exactly as a fresh run reads them, and the saved rows are reused only when every
 * part of that fingerprint matches what was saved ({@link describeCheckpointMismatch}). The advisor then regenerates
 * the candidate list and re-runs the baseline under the saved seed, and refuses the saved rows unless both come out
 * identical (`runUpgradeAnalysis`'s `checkpoint.resume`). Every row, old and new, is valued on the price snapshot
 * the run started with, so a table never mixes two price bases.
 *
 * Kept on this device only (`DEVICE_ONLY_STORE_KEY_PREFIXES` in sync-ownership.js): it is rewritten every few
 * seconds while a run goes, and is meaningless away from the tab that measured it. Written with `storage.update`
 * under a run id, so a fresh Analyze in another tab takes the record over and this tab stops writing to it.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import { talismanInputsSignature } from './talisman-upgrade-candidates.js';
import { simBuild } from '../../utils/script-version.js';

/** Unscoped storage key; scoped per character with `characterKey` */
export const UPGRADE_CHECKPOINT_KEY = 'combatSimUpgradeCheckpoint';
/** The record version this build writes and reads */
export const CHECKPOINT_VERSION = 1;
/** A checkpoint older than this is not offered: its frozen prices are too old to rank on */
export const CHECKPOINT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** The setting that switches checkpoints on */
export const CHECKPOINT_SETTING = 'combatSim_resumeUpgradeAnalysis';
/** Shortest gap between two checkpoint writes while a run goes */
export const CHECKPOINT_WRITE_INTERVAL_MS = 2000;
const STORE = 'combatExport';

/**
 * Settings the analysis reads while it runs, beyond the panel: a change to any of them changes what a resumed run
 * would measure or how it is priced, so it refuses the saved rows. `combatSim_sharedSeed` off means no seed, and
 * then there is nothing to resume at all (see {@link checkpointsEnabled}).
 */
export const CHECKPOINT_RUN_SETTINGS = [
    'combatSim_sharedSeed',
    'combatSim_upgradeSkipSkillingRooms',
    'combatSim_stopClearLosers',
    'combatSim_taskDamage',
    'upgradeAdvisor_compareRoutes',
    'equipmentWatch_routePreference',
    'profitCalc_pricingMode',
];

/** What each fingerprint part means to a player, for the "can't resume" line */
const PART_LABELS = {
    character: 'the character or analysed player',
    build: 'the Toolasha version',
    game: 'the game data (a game update)',
    party: 'the equipment, levels or abilities (yours or a party member’s)',
    zone: 'the zone or tier',
    run: 'the hours or precision',
    buffs: 'the community buffs',
    upgrades: 'the upgrade choices (sets, steps or targets)',
    settings: 'a simulator or pricing setting',
    rules: 'the game rules (live or test-server)',
};

/** Params the fingerprint files under a part of its own; the rest go under `upgrades` */
const OWN_PART_PARAMS = new Set([
    'playerDTOs',
    'playerIndex',
    'selfHrid',
    'zoneHrid',
    'difficultyTier',
    'hours',
    'precision',
    'communityBuffs',
]);

/**
 * Whether checkpoints are switched on. A run without a shared seed draws fresh random numbers for every sim, so
 * its baseline cannot be reproduced and its rows cannot be joined by later ones: no checkpoint then.
 * @returns {boolean}
 */
export function checkpointsEnabled() {
    return (
        config.getSettingValue(CHECKPOINT_SETTING, true) !== false &&
        config.getSettingValue('combatSim_sharedSeed', true) !== false
    );
}

/** JSON with object keys sorted, so equal values always print the same */
function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value)
            .sort()
            .filter((key) => value[key] !== undefined)
            .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
            .join(',')}}`;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return `"${String(value)}"`;
    return JSON.stringify(value) ?? 'null';
}

/**
 * A short digest of a string: two independent 32-bit FNV-1a passes. Not cryptographic; it only has to tell an
 * edited build from an unedited one.
 * @param {string} text - Input
 * @returns {string} 16 hex digits
 */
export function digest(text) {
    let a = 0x811c9dc5;
    let b = 0x01000193 ^ 0x5bd1e995;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        a = Math.imul(a ^ code, 0x01000193) >>> 0;
        b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
        b ^= b >>> 15;
    }
    return a.toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/**
 * A digest of any JSON-like value, keys sorted.
 * @param {*} value - Value
 * @returns {string} Digest
 */
export function valueDigest(value) {
    return digest(stableStringify(value));
}

/**
 * The fingerprint of one analysis: a digest per part of what decides its rows. Two runs with equal fingerprints
 * measure the same thing; any part that differs names what changed.
 * @param {Object} params - The `runUpgradeAnalysis` params, as the panel builds them
 * @param {Object} options
 * @param {string|null} options.ownerId - The live character's id
 * @param {(dto: Object) => string} options.dtoSignature - A whole-build signature of one player DTO
 * @param {string|null} [options.version] - Script version (default: the running build's)
 * @param {string|number|null} [options.gameVersion] - The game data version (`initClientData.gameVersion`): a game
 *   update can change a candidate's stats without touching the baseline the resume re-runs
 * @param {Object} [options.settings] - The {@link CHECKPOINT_RUN_SETTINGS} values (default: read now)
 * @param {string|null} [options.rules] - `testRulesStamp` of the run's game data: null on live rules
 * @returns {Object<string, string>} Part name → digest
 */
export function checkpointFingerprint(
    params,
    { ownerId, dtoSignature, version = simBuild(), gameVersion = null, settings = null, rules = null }
) {
    const upgrades = {};
    for (const [key, value] of Object.entries(params || {})) {
        if (!OWN_PART_PARAMS.has(key)) upgrades[key] = value;
    }
    // The talisman rows by their lines only: a reroll's coin price can move between a run and its resume without
    // changing which rows exist, and the saved rows keep the price they were measured at
    if ('talismanInputs' in upgrades) upgrades.talismanInputs = talismanInputsSignature(upgrades.talismanInputs);
    const settingValues =
        settings ?? Object.fromEntries(CHECKPOINT_RUN_SETTINGS.map((id) => [id, config.getSettingValue(id)]));
    return {
        character: valueDigest([ownerId ?? null, params.playerIndex, params.selfHrid ?? null]),
        build: valueDigest(version ?? null),
        game: valueDigest(gameVersion ?? null),
        party: valueDigest((params.playerDTOs || []).map((dto) => dtoSignature(dto))),
        zone: valueDigest([params.zoneHrid ?? null, params.difficultyTier ?? null]),
        run: valueDigest([params.hours ?? null, params.precision ?? null]),
        buffs: valueDigest(params.communityBuffs ?? null),
        upgrades: valueDigest(upgrades),
        settings: valueDigest(settingValues),
        // Null on live rules, the patch's stamp on the test server's: rows of one never resume into the other
        rules: valueDigest(rules ?? null),
    };
}

/**
 * What changed between a saved fingerprint and the one read now, in words.
 * @param {Object|null|undefined} saved - The checkpoint's fingerprint
 * @param {Object} current - The fingerprint read now
 * @returns {string[]} One label per part that differs (every part when nothing was saved)
 */
export function describeCheckpointMismatch(saved, current) {
    const parts = Object.keys(PART_LABELS);
    if (!saved || typeof saved !== 'object') return parts.map((part) => PART_LABELS[part]);
    return parts.filter((part) => saved[part] !== current?.[part]).map((part) => PART_LABELS[part]);
}

/**
 * The digest a baseline's metrics are compared by. The baseline re-run on resume, under the saved seed and price
 * snapshot, must reproduce it exactly, or the saved rows were measured against something else.
 * @param {Object} metrics - `computeMetrics` of the baseline
 * @returns {string} Digest
 */
export function baselineDigest(metrics) {
    return valueDigest(metrics ?? null);
}

/**
 * Whether a stored value is a checkpoint this build can resume: the right version, this build's, not cleared,
 * not too old, and holding a measured baseline.
 * @param {*} record - Stored value
 * @param {Object} [options]
 * @param {string|null} [options.ownerId] - Whose it must be
 * @param {number} [options.now] - Epoch ms
 * @returns {boolean}
 */
export function isResumableCheckpoint(record, { ownerId, now = Date.now() } = {}) {
    if (!record || typeof record !== 'object' || record.cleared) return false;
    if (record.v !== CHECKPOINT_VERSION) return false;
    if ((record.scriptVersion ?? null) !== simBuild()) return false;
    if (ownerId !== undefined && (record.ownerId ?? null) !== (ownerId ?? null)) return false;
    if (!Number.isFinite(record.savedAt) || now - record.savedAt > CHECKPOINT_MAX_AGE_MS) return false;
    if (now - record.savedAt < -60_000) return false;
    if (!record.baselineDigest || record.seed == null) return false;
    if (!Array.isArray(record.candidateKeys) || !Array.isArray(record.candidates)) return false;
    if (record.candidateKeys.length !== record.candidates.length) return false;
    if (!Array.isArray(record.rows) || !Array.isArray(record.priceEntries)) return false;
    return record.rows.every(
        (entry) =>
            Array.isArray(entry) &&
            Number.isInteger(entry[0]) &&
            entry[0] >= 0 &&
            entry[0] < record.candidates.length &&
            entry[1] &&
            typeof entry[1] === 'object'
    );
}

/**
 * How many options of a checkpoint were part-way through a staged search: measured for some of the hours, no row yet.
 * @param {Object} record - A resumable record
 * @returns {number}
 */
export function partWayCount(record) {
    const done = new Set(record.rows.map(([index]) => index));
    return (Array.isArray(record.stages) ? record.stages : []).filter(([index]) => !done.has(index)).length;
}

/**
 * Read a checkpoint. Anything not resumable (cleared, stale, another build's or another character's, malformed)
 * reads as nothing; it is left in storage, where the next run's write replaces it.
 * @param {string} key - The scoped key
 * @param {Object} [options] - See {@link isResumableCheckpoint}
 * @returns {Promise<Object|null>}
 */
export async function loadCheckpoint(key, options = {}) {
    try {
        const record = await storage.get(key, STORE, null);
        return isResumableCheckpoint(record, options) ? record : null;
    } catch (error) {
        console.error('[UpgradeCheckpoint] Reading the checkpoint failed:', error);
        return null;
    }
}

/**
 * Forget a checkpoint. With `runId`, only while that run still owns the record (a finished run must not drop
 * another tab's newer one).
 * @param {string} key - The scoped key
 * @param {Object} [options]
 * @param {string} [options.runId] - Clear only this run's record
 * @returns {Promise<boolean>} Whether a clear was written
 */
export async function clearCheckpoint(key, { runId } = {}) {
    try {
        const result = await storage.update(
            key,
            (current) => {
                if (runId !== undefined && current?.runId !== runId) return undefined;
                if (current?.cleared && runId === undefined) return undefined;
                return { cleared: true, at: Date.now() };
            },
            STORE
        );
        return Boolean(result?.written);
    } catch (error) {
        console.error('[UpgradeCheckpoint] Clearing the checkpoint failed:', error);
        return false;
    }
}

/** A fresh run id */
function newRunId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The writer one run keeps its checkpoint with.
 *
 * Nothing is written until the baseline is measured: before that there is no row to keep and nothing to check a
 * resume against. After it, a write at once when none went out in the last {@link CHECKPOINT_WRITE_INTERVAL_MS}
 * (so the baseline and the first row land straight away), otherwise one when the interval is up: one at a time, the latest
 * state each time; a page closing flushes what is pending (`storage.onBeforeTeardown`).
 *
 * Ownership: `claim()` takes the record for this run (a fresh run replaces whatever was there; a resume takes the
 * record only while it is still the one it loaded). Every later write lands only while the stored run id is still
 * this run's, so another tab's fresh Analyze or resume wins, and this tab stops writing and reports it.
 *
 * States: `idle` (nothing written yet), `saved`, `failed` (the last write did not land; the previous record
 * stands), `taken` (another run owns the record now; nothing more is written), `closed`.
 * @param {Object} options
 * @param {string} options.key - The scoped key, worked out when the run started
 * @param {string|null} options.ownerId - The character the run is for
 * @param {Object} options.fingerprint - {@link checkpointFingerprint}
 * @param {Object} options.summary - What the banner names: `{zoneHrid, difficultyTier, hours, upgradeModes,
 *   characterName}`
 * @param {Object|null} [options.resumeOf] - The loaded record this run resumes
 * @param {() => number} [options.now] - Clock
 * @returns {Object} Writer
 */
export function createCheckpointWriter({ key, ownerId, fingerprint, summary, resumeOf = null, now = Date.now }) {
    const runId = newRunId();
    const state = {
        startedAt: resumeOf?.startedAt ?? now(),
        seed: null,
        priceEntries: null,
        candidates: null,
        candidateKeys: null,
        baselineDigest: null,
        rows: new Map(),
        stages: new Map(),
        firstPassMs: 0,
    };
    let status = 'idle';
    let timer = null;
    let inFlight = null;
    let dirty = false;
    let ready = false;
    /** When the last write went out; a reload right after a quiet spell then loses nothing */
    let lastWriteAt = -Infinity;
    let unsubscribeTeardown = null;
    const listeners = new Set();

    const setStatus = (next) => {
        if (status === next) return;
        status = next;
        for (const listener of listeners) {
            try {
                listener(status);
            } catch (error) {
                console.error('[UpgradeCheckpoint] Status listener failed:', error);
            }
        }
    };

    const record = () => ({
        v: CHECKPOINT_VERSION,
        runId,
        ownerId: ownerId ?? null,
        scriptVersion: simBuild(),
        startedAt: state.startedAt,
        savedAt: now(),
        fingerprint,
        summary: { ...summary, total: state.candidates?.length ?? 0 },
        seed: state.seed,
        priceEntries: state.priceEntries,
        candidates: state.candidates,
        candidateKeys: state.candidateKeys,
        baselineDigest: state.baselineDigest,
        rows: [...state.rows.entries()],
        // Of a staged search, what each fight has measured so far, by the place of its first option: a few figures
        // each, never a row. A build without stages never reads this record (`scriptVersion`)
        stages: [...state.stages.entries()],
        firstPassMs: state.firstPassMs,
    });

    /**
     * One write, opened before its first await so a teardown listener can still land it.
     * @returns {Promise<void>}
     */
    const write = () => {
        if (status === 'taken' || status === 'closed' || !ready) return Promise.resolve();
        // Turned off while the run goes: nothing more is written (what is stored is no longer offered either)
        if (!checkpointsEnabled()) return Promise.resolve();
        dirty = false;
        lastWriteAt = now();
        const next = record();
        const pending = storage.update(key, (current) => (current?.runId === runId ? next : undefined), STORE);
        inFlight = (async () => {
            try {
                const result = await pending;
                if (!result) setStatus('failed');
                else if (!result.written) setStatus('taken');
                else setStatus('saved');
            } catch (error) {
                console.error('[UpgradeCheckpoint] Saving the checkpoint failed:', error);
                setStatus('failed');
            } finally {
                inFlight = null;
            }
            if (dirty && !timer && status !== 'taken' && status !== 'closed') schedule();
        })();
        return inFlight;
    };

    const schedule = () => {
        if (timer || status === 'taken' || status === 'closed') return;
        // Leading edge: nothing went out lately, so this change goes now rather than after a full interval. A reload
        // in that interval lost the run live; the page-close flush is not enough on its own
        const wait = Math.max(0, lastWriteAt + CHECKPOINT_WRITE_INTERVAL_MS - now());
        if (wait === 0 && !inFlight) {
            write();
            return;
        }
        timer = setTimeout(() => {
            timer = null;
            if (inFlight) {
                dirty = true;
                return;
            }
            write();
        }, wait || CHECKPOINT_WRITE_INTERVAL_MS);
    };

    const touch = () => {
        dirty = true;
        schedule();
    };

    return {
        runId,
        /** @returns {string} The writer's state (see above) */
        get status() {
            return status;
        },
        /** When the run's prices were read: the start of the first session of this run */
        get startedAt() {
            return state.startedAt;
        },
        /**
         * Be told when the state changes.
         * @param {(status: string) => void} listener - Listener
         * @returns {Function} Unsubscribe
         */
        onStatus(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        /**
         * Take the record for this run. A fresh run replaces whatever is stored (and so takes it from any other
         * tab still writing to it); a resume takes it only while it is still the record it loaded.
         * @returns {Promise<boolean>} Whether this run now owns the record
         */
        async claim() {
            const loadedRunId = resumeOf?.runId;
            let result = null;
            try {
                result = await storage.update(
                    key,
                    (current) => {
                        if (resumeOf) {
                            if (current?.runId !== loadedRunId || current?.cleared) return undefined;
                            return { ...current, runId };
                        }
                        return { cleared: true, at: now(), runId };
                    },
                    STORE
                );
            } catch (error) {
                console.error('[UpgradeCheckpoint] Claiming the checkpoint failed:', error);
            }
            if (!result) {
                setStatus('failed');
                return false;
            }
            if (!result.written) {
                setStatus('taken');
                return false;
            }
            unsubscribeTeardown = storage.onBeforeTeardown?.(() => {
                if (dirty && ready && status !== 'taken' && status !== 'closed') {
                    clearTimeout(timer);
                    timer = null;
                    write();
                }
            });
            return true;
        },
        /**
         * What the run is measuring, once its candidates and prices are fixed: held, not written yet.
         * @param {{seed: number, priceEntries: Array, candidates: Array, candidateKeys: string[], rows?: Map,
         *   stages?: Array, firstPassMs?: number}} info - From the advisor's `onStart`
         */
        begin(info) {
            state.seed = info.seed;
            state.priceEntries = info.priceEntries;
            state.candidates = info.candidates;
            state.candidateKeys = info.candidateKeys;
            // Copies: the run hands these same row objects on, and later passes change them in place
            state.rows = new Map((info.rows || []).map(([index, row]) => [index, structuredClone(row)]));
            state.stages = new Map(info.stages || []);
            state.firstPassMs = info.firstPassMs || 0;
        },
        /**
         * The baseline is measured: from here the record is worth writing.
         * @param {string} digestValue - {@link baselineDigest}
         */
        baseline(digestValue) {
            state.baselineDigest = digestValue;
            ready = true;
            touch();
        },
        /**
         * One candidate finished. Copied now: later passes (ranking, re-sims) change the row objects in place.
         * @param {number} index - Its place in the candidate list
         * @param {Object} row - The measured row
         * @param {number} firstPassMs - First-pass time so far, every session of this run together
         */
        row(index, row, firstPassMs) {
            try {
                state.rows.set(index, structuredClone(row));
            } catch (error) {
                console.error('[UpgradeCheckpoint] A row could not be kept:', error);
                return;
            }
            state.firstPassMs = firstPassMs;
            touch();
        },
        /**
         * One fight of a staged search ended a stage: what it has measured so far replaces what was kept of it.
         * @param {number} index - The place of its first option in the candidate list
         * @param {{stages: number, seeds: number[], measured: Object}} stage - From the advisor's `onStage`
         * @param {number} firstPassMs - As {@link row} takes it
         */
        stage(index, stage, firstPassMs) {
            state.stages.set(index, structuredClone(stage));
            state.firstPassMs = firstPassMs;
            touch();
        },
        /**
         * Write whatever is pending now, and wait for it.
         * @returns {Promise<void>}
         */
        async flush() {
            clearTimeout(timer);
            timer = null;
            if (inFlight) await inFlight;
            if (dirty) await write();
        },
        /**
         * The run is over. `finished`: it measured everything, so the record is cleared (while still this run's).
         * Otherwise (stopped, failed) what is pending is written and the record kept for a resume.
         * @param {{finished: boolean}} outcome - How it ended
         * @returns {Promise<void>}
         */
        async close({ finished }) {
            clearTimeout(timer);
            timer = null;
            unsubscribeTeardown?.();
            unsubscribeTeardown = null;
            if (inFlight) await inFlight;
            if (finished) {
                if (status !== 'taken') await clearCheckpoint(key, { runId });
            } else if (dirty) {
                await write();
            }
            setStatus('closed');
            listeners.clear();
        },
    };
}
