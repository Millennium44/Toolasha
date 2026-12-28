/**
 * Combat Simulator Runner
 * Runs simulations in parallel Web Workers for maximum speed.
 *
 * For large simulations (>= 20 hours), the time is split across multiple
 * workers (up to 4) running in parallel. Results are merged by summing
 * all additive counters. For small simulations, a single worker is used.
 */

// The ?worker suffix is handled by rollup's workerBundlePlugin at build time
import WORKER_SCRIPT from './combat-sim-worker-entry.js?worker';
import config from '../../core/config.js';
import { isMobileMode } from '../../utils/mobile.js';
import { createIdlePoolReaper } from '../../utils/worker-pool.js';
import { deriveSeed } from './engine/rng.js';
import { TASK_DAMAGE_OFF, TASK_DAMAGE_PER_MONSTER, normalizeTaskDamageMode } from './engine/task-damage-mode.js';

let workerBlobURL = null;
/** Wrappers running a chunk right now. `cancelSimulation` terminates these. */
let activeWorkers = [];
/**
 * Wrappers with nothing to do, kept warm for the next chunk.
 *
 * A worker is not cheap to start: the whole engine bundle is parsed and
 * instantiated, and the first message hands it a structured clone of the game
 * data. The labyrinth live readout replays the fight in progress every four
 * seconds, on the thread that draws the game, and was paying both every time.
 * Each entry is `{ worker, gameData }` - the game-data payload that worker was
 * last given, so a matching chunk can leave it out of the message entirely.
 */
let idleWorkers = [];
let taskIdCounter = 0;
/**
 * Rejections to fire on cancel, each with whether its chunk was started with
 * its own abort signal. Such a chunk (a Trial Sim run) is stopped by its owner
 * through that signal, so the shared cancels leave it alone unless told otherwise.
 */
let pendingRejects = [];

const MIN_HOURS_PER_WORKER = 20;
const MAX_WORKERS = 4;

/**
 * Idle workers kept at once. Each holds its own clone of the game data, so the
 * pool is capped at the widest single run (MAX_WORKERS) and no wider.
 */
const MAX_IDLE_WORKERS = MAX_WORKERS;

/**
 * How long an unused worker is kept. Long enough to span the live replay's
 * four-second cadence and a user reading one result before asking for the next,
 * short enough that a session that simulated once does not hold a thread and a
 * copy of the game data for the rest of the evening.
 */
const IDLE_WORKER_MS = 60 * 1000;

/**
 * Silence from a simulation worker before it is presumed dead.
 *
 * A worker the browser kills for memory - or one wedged in a loop - posts
 * neither a result nor an error, and its promise would never settle. That is
 * worse than one lost result with a pool: the wrapper stays in `activeWorkers`
 * for the life of the page, and the idle reaper is busy-guarded on exactly that
 * list, so every warm worker and its clone of the game data is held for ever.
 *
 * Measured against silence, not elapsed time: every message for the task -
 * a progress tick included - re-arms it, so a legitimately long run is never
 * cut short. Same window the all-zones coordinator gives its children.
 */
const WORKER_STALL_MS = 120_000;

const idleReaper = createIdlePoolReaper(
    () => terminateIdleWorkers(),
    IDLE_WORKER_MS,
    // A chunk still running is not idle: its worker is not in the idle list,
    // but it will be released into it the moment it finishes.
    () => activeWorkers.length > 0
);

/**
 * @returns {number} Max worker count from setting, or hardware concurrency if 0/unset
 */
export function getMaxWorkers() {
    const setting = config.getSetting('combatSim_maxThreads') || 0;
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    // Normally the machine has the last word: more workers than cores is more
    // memory and more contention for no more throughput. Someone who wants the
    // number taken literally can say so.
    // With the caps ignored, 0 means every core and the phone limit is lifted too: the player asked for it.
    if (config.getSetting('combatSim_uncapThreads')) return setting > 0 ? setting : cores;
    const cap = setting > 0 ? Math.min(setting, cores) : Math.min(MAX_WORKERS, cores);
    // A phone reporting eight logical cores is not offering eight cores' worth
    // of simulation: every worker holds its own clone of the game data, the
    // thermal budget is a fraction of a desktop's, and the game itself is
    // running in the same tab. Two is the honest ceiling there — overridable
    // like everything else via the explicit thread setting + uncap.
    return isMobileMode() ? Math.min(cap, MOBILE_MAX_WORKERS) : cap;
}

/** Worker ceiling under mobile mode — memory and thermals, not core count */
const MOBILE_MAX_WORKERS = 2;

/**
 * How many workers one `runSimulation` will split itself across.
 *
 * A long run is chopped into chunks of hours and simulated in parallel; a short
 * one is a single worker, because splitting an hour four ways costs more in
 * startup than it saves. Callers that want to run several *simulations* at once
 * need this to know how much of the machine each one is already using — four
 * candidates at four workers apiece on a four-worker budget is sixteen workers
 * fighting over four cores, which is slower than doing them in turn.
 *
 * @param {number} hours - Simulated hours for one run
 * @returns {number} Workers that run will use
 */
export function plannedWorkerCount(hours) {
    const maxWorkers = getMaxWorkers();
    return hours >= MIN_HOURS_PER_WORKER * 2 ? Math.min(maxWorkers, Math.floor(hours / MIN_HOURS_PER_WORKER)) : 1;
}

/**
 * Get or create the worker Blob URL (created once, reused).
 * @returns {string}
 */
export function getWorkerURL() {
    if (!workerBlobURL) {
        const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });
        workerBlobURL = URL.createObjectURL(blob);
    }
    return workerBlobURL;
}

/**
 * Build the buffs every player in the sim shares: community buffs, and guild
 * combat buffs when a caller passes them.
 *
 * Moo Pass is deliberately not here: it is one character's own subscription,
 * so it rides on that player's DTO (`dto.mooPass`) and `buildPlayerExtraBuffs`
 * grants it per player. A shared Moo Pass handed the current character's wisdom
 * to every party member. `communityBuffs.mooPass` is ignored.
 * @param {Object} communityBuffs - { comExp, comDrop }
 * @param {Array} [guildCombatBuffs] - Pre-computed guild buff objects for /action_types/combat
 * @returns {Array<Object>}
 */
export function buildExtraBuffs(communityBuffs, guildCombatBuffs) {
    const extraBuffs = [];

    if (communityBuffs?.comExp > 0) {
        extraBuffs.push({
            uniqueHrid: '/buff_uniques/experience_community_buff',
            typeHrid: '/buff_types/wisdom',
            ratioBoost: 0,
            ratioBoostLevelBonus: 0,
            flatBoost: 0.005 * (communityBuffs.comExp - 1) + 0.2,
            flatBoostLevelBonus: 0,
            startTime: '0001-01-01T00:00:00Z',
            duration: 0,
        });
    }

    if (communityBuffs?.comDrop > 0) {
        extraBuffs.push({
            uniqueHrid: '/buff_uniques/combat_community_buff',
            typeHrid: '/buff_types/combat_drop_quantity',
            ratioBoost: 0,
            ratioBoostLevelBonus: 0,
            flatBoost: 0.005 * (communityBuffs.comDrop - 1) + 0.2,
            flatBoostLevelBonus: 0,
            startTime: '0001-01-01T00:00:00Z',
            duration: 0,
        });
    }

    if (Array.isArray(guildCombatBuffs)) {
        extraBuffs.push(...guildCombatBuffs);
    }

    return extraBuffs;
}

/**
 * Whether two game-data payloads carry the same maps.
 *
 * Reference equality per map, not a deep compare: every payload is assembled
 * from the single `init_client_data` object (see `buildGameDataPayload`), so
 * identical map references mean identical data, and a reload replaces that
 * object wholesale - data-manager assigns a new `initClientData` - which shows
 * up here as a different reference on every map. The compare is fifteen pointer
 * checks, against a structured clone of tens of megabytes.
 *
 * @param {Object|null} a - Payload a worker was last given
 * @param {Object|null} b - Payload about to be sent
 * @returns {boolean} True when b can be left out of the message
 */
function sameGameData(a, b) {
    if (!a || !b) return false;
    const keysA = Object.keys(a);
    if (keysA.length !== Object.keys(b).length) return false;
    return keysA.every((key) => a[key] === b[key]);
}

/**
 * A worker ready to run this chunk - reused when one is warm, built when not.
 * @param {Object|null} gameData - The chunk's game-data payload
 * @returns {{worker: Worker, gameData: Object|null}} Wrapper, removed from the idle list
 */
function acquireWorker(gameData) {
    const index = idleWorkers.findIndex((wrapper) => sameGameData(wrapper.gameData, gameData));
    if (index >= 0) return idleWorkers.splice(index, 1)[0];

    // Nothing warm holds this game data. Rather than reason about what a run
    // may have derived from the old data inside that worker, an idle one is
    // thrown away and a fresh worker built: the worst case is exactly the
    // previous behaviour, one new worker per chunk.
    const stale = idleWorkers.pop();
    if (stale) stale.worker.terminate();
    return { worker: new Worker(getWorkerURL()), gameData: null };
}

/**
 * Hand a finished worker back to the idle list.
 * @param {{worker: Worker, gameData: Object|null}} wrapper - Wrapper that just finished
 */
function releaseWorker(wrapper) {
    // Detach first: a late message from the run just finished must not reach
    // the handlers of the run that picks this worker up next.
    wrapper.worker.onmessage = null;
    wrapper.worker.onerror = null;
    // Drop the finished run's closure too - it holds that run's message, and an
    // idle wrapper would otherwise keep the whole payload alive.
    wrapper.disarmStall = null;
    wrapper.scoped = false;

    if (idleWorkers.length >= MAX_IDLE_WORKERS) {
        wrapper.worker.terminate();
        return;
    }
    idleWorkers.push(wrapper);
    idleReaper.touch();
}

/**
 * Whether any chunk is in a worker right now, whoever started it. A batch of simulations is not seen between two of
 * its chunks: the runner has no notion of one.
 * @returns {boolean}
 */
export function isSimulationInFlight() {
    return activeWorkers.length > 0;
}

/**
 * Terminate every idle worker. Runs in flight are untouched.
 */
export function terminateIdleWorkers() {
    for (const wrapper of idleWorkers) {
        wrapper.worker.terminate();
    }
    idleWorkers = [];
    idleReaper.cancel();
}

/**
 * Run a single simulation chunk in a Worker.
 * @param {Object} message - Worker message payload
 * @param {Function} [onProgress] - Progress callback (0-100 for this chunk)
 * @returns {Promise<Object>} SimResult
 */
/**
 * The test-server-only hrids a value names (items, abilities, zones), from the list the `testrules` library
 * publishes; empty when the library is not loaded. Read off the page global rather than imported, so this module
 * carries no copy of the patch.
 * @param {*} value - A DTO or a whole run message
 * @param {Object} [options]
 * @param {string[]} [options.skip] - Top-level keys not to walk (a message's `gameData`)
 * @param {Set<string>|null} [options.only] - The hrids to look for; the published list when left out
 * @returns {string[]}
 */
export function testOnlyHridsIn(value, { skip = [], only = publishedOnlyHrids() } = {}) {
    if (!only?.size) return [];
    const found = new Set();
    const walk = (node, depth) => {
        if (typeof node === 'string') {
            if (only.has(node)) found.add(node);
        } else if (node && typeof node === 'object' && depth < 12) {
            for (const [key, child] of Object.entries(node)) {
                if (depth === 0 && skip.includes(key)) continue;
                if (only.has(key)) found.add(key);
                walk(child, depth + 1);
            }
        }
    };
    walk(value, 0);
    return [...found];
}

/** The published list as a Set, built once per list the library publishes */
let onlyHridsCache = { list: null, set: null };

/**
 * The test-server-only hrids the `testrules` library publishes, or null when it is not loaded.
 * @returns {Set<string>|null}
 */
function publishedOnlyHrids() {
    let list = null;
    try {
        const root = typeof window !== 'undefined' ? window : globalThis;
        list = root?.Toolasha?.Testrules?.onlyHrids;
    } catch {
        list = null;
    }
    if (!Array.isArray(list) || !list.length) return null;
    if (onlyHridsCache.list !== list) onlyHridsCache = { list, set: new Set(list) };
    return onlyHridsCache.set;
}

/** Per item map (stable for a page's data and for one overlay): the listed hrids that data lacks */
const missingByItemMap = new WeakMap();

/**
 * The listed test-only hrids a game data payload lacks: all of them on live data, none on the test server or the
 * overlay. Worked out once per data, so a run on data that has them all walks nothing.
 * @param {Object} gameData
 * @param {Set<string>} only
 * @returns {Set<string>}
 */
function onlyHridsMissingFrom(gameData, only) {
    const key = gameData.itemDetailMap && typeof gameData.itemDetailMap === 'object' ? gameData.itemDetailMap : null;
    const held = key ? missingByItemMap.get(key) : null;
    if (held && held.only === only && held.abilities === gameData.abilityDetailMap) return held.missing;
    const mapFor = (hrid) =>
        hrid.startsWith('/items/')
            ? gameData.itemDetailMap
            : hrid.startsWith('/abilities/')
              ? gameData.abilityDetailMap
              : hrid.startsWith('/actions/')
                ? gameData.actionDetailMap
                : null;
    const missing = new Set(
        [...only].filter((hrid) => !Object.prototype.hasOwnProperty.call(mapFor(hrid) || {}, hrid))
    );
    if (key) missingByItemMap.set(key, { only, abilities: gameData.abilityDetailMap, missing });
    return missing;
}

/**
 * The test-server-only hrids a run message names that its own game data lacks. A build edited under the Combat
 * Sim's test-server rules (a belt, a new ability, a new zone) and then run on live data, by any panel: the engine
 * would meet an hrid it cannot resolve, so the run is refused here, where every simulation passes. Walks the
 * message only when the data lacks some listed hrid (live data without the library's list walks nothing either).
 * @param {Object} message - A worker message (`gameData` plus the run's builds and zone)
 * @returns {string[]}
 */
export function testOnlyHridsMissing(message) {
    const gameData = message?.gameData;
    if (!gameData) return [];
    const only = publishedOnlyHrids();
    if (!only) return [];
    const missing = onlyHridsMissingFrom(gameData, only);
    if (!missing.size) return [];
    return testOnlyHridsIn(message, { skip: ['gameData'], only: missing });
}

export function runWorkerChunk(message, onProgress, { signal, scoped = Boolean(signal) } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Simulation canceled.'));
            return;
        }
        const missing = testOnlyHridsMissing(message);
        if (missing.length) {
            reject(
                new Error(
                    // Neutral: this refuses every sim that passes here (the Lab, trials, Upgrade, Party), most of
                    // which have no test-server rules to turn on; Simulate and All Zones say more before they get here
                    `This build uses ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', ...' : ''}, ` +
                        'which only the test server has.'
                )
            );
            return;
        }
        const wrapper = acquireWorker(message.gameData);
        const worker = wrapper.worker;
        // Cleared by `releaseWorker`, so a pooled worker is not still marked
        // for the next chunk that borrows it
        wrapper.scoped = scoped;
        activeWorkers.push(wrapper);
        const pending = { reject, scoped };
        pendingRejects.push(pending);

        let stallTimer = null;
        const disarmStall = () => {
            if (stallTimer !== null) clearTimeout(stallTimer);
            stallTimer = null;
        };
        // So a cancel can drop this chunk's deadline along with its worker
        wrapper.disarmStall = disarmStall;

        const cleanup = () => {
            disarmStall();
            signal?.removeEventListener('abort', abort);
            activeWorkers = activeWorkers.filter((w) => w !== wrapper);
            pendingRejects = pendingRejects.filter((entry) => entry !== pending);
        };

        const abort = () => {
            worker.terminate();
            cleanup();
            reject(new Error('Simulation canceled.'));
        };
        signal?.addEventListener('abort', abort, { once: true });

        const armStall = () => {
            disarmStall();
            stallTimer = setTimeout(() => {
                stallTimer = null;
                // Nothing can say what state a worker that stopped answering is
                // in, so it is terminated rather than pooled.
                worker.terminate();
                cleanup();
                reject(new Error(`No word from the simulation worker for ${Math.round(WORKER_STALL_MS / 1000)}s`));
            }, WORKER_STALL_MS);
            // Never hold a test runner or a node process open on our account
            if (typeof stallTimer === 'object' && stallTimer?.unref) stallTimer.unref();
        };

        worker.onmessage = (event) => {
            const msg = event.data;
            if (msg.taskId !== message.taskId) return;
            armStall();

            if (msg.type === 'progress') {
                if (onProgress) onProgress(msg.progress);
            } else if (msg.type === 'result') {
                cleanup();
                releaseWorker(wrapper);
                resolve(msg.simResult);
            } else if (msg.type === 'error') {
                // The worker caught this itself and is still healthy - the
                // per-run state lives on the simulator instance it just dropped
                cleanup();
                releaseWorker(wrapper);
                reject(new Error(msg.error));
            }
        };

        worker.onerror = (error) => {
            // An uncaught worker-level failure says nothing about what state the
            // worker is in. It does not go back in the pool.
            worker.terminate();
            cleanup();
            reject(new Error(error.message || 'Worker error'));
        };

        // A warm worker already holds these maps in its engine singleton, and
        // the game data is by far the largest thing in the message -
        // structuredClone copies all of it into the worker on every post.
        // Leaving it out is the whole point of keeping the worker.
        const outbound = wrapper.gameData ? { ...message, gameData: undefined } : message;
        if (!wrapper.gameData) wrapper.gameData = message.gameData || null;
        armStall();
        try {
            worker.postMessage(outbound);
        } catch (error) {
            // A payload that will not structured-clone throws here. Without this
            // the wrapper never leaves `activeWorkers` and the reaper, guarded on
            // that list, stops reaping for the rest of the session.
            worker.terminate();
            cleanup();
            reject(error instanceof Error ? error : new Error(String(error)));
        }
    });
}

/**
 * Merge multiple SimResults into one by summing all additive counters.
 * @param {Array<Object>} results - Array of SimResult objects
 * @returns {Object} Merged SimResult
 */
function mergeSimResults(results) {
    if (results.length === 1) return results[0];

    const merged = structuredClone(results[0]);

    // Close chunk 0's still-open OOM window (later chunks are closed in the loop below)
    if (merged.playerRanOutOfManaTime) {
        for (const stat of Object.values(merged.playerRanOutOfManaTime)) {
            if (stat.isOutOfMana) {
                stat.totalTimeForOutOfMana += merged.simulatedTime - stat.startTimeForOutOfMana;
                stat.isOutOfMana = false;
            }
        }
    }

    for (let i = 1; i < results.length; i++) {
        const r = results[i];

        // Encounters
        merged.encounters += r.encounters;

        // A maximum merges as a maximum — summing or keeping chunk 0's value
        // would misreport the peak for any multi-worker run
        merged.maxEnrageStack = Math.max(merged.maxEnrageStack || 0, r.maxEnrageStack || 0);

        // Deaths (per unit hrid)
        for (const [hrid, count] of Object.entries(r.deaths)) {
            merged.deaths[hrid] = (merged.deaths[hrid] || 0) + count;
        }
        for (const [hrid, byTier] of Object.entries(r.monsterKillsByTier || {})) {
            merged.monsterKillsByTier ??= {};
            const into = (merged.monsterKillsByTier[hrid] ??= {});
            for (const [tier, count] of Object.entries(byTier)) into[tier] = (into[tier] || 0) + count;
        }

        // Kill-time loot stats (per player → per monster → per stat tuple) and
        // dungeon completions by drop quantity (per player → per quantity):
        // counts, so the run's histogram is the chunks' summed key by key. The
        // end-of-run multipliers stay chunk 0's; they are only read for a
        // result that lacks these histograms.
        if (r.lootStates) {
            if (!merged.lootStates) merged.lootStates = {};
            for (const [playerHrid, monsters] of Object.entries(r.lootStates)) {
                const intoPlayer = (merged.lootStates[playerHrid] ??= {});
                for (const [monsterHrid, buckets] of Object.entries(monsters)) {
                    const intoMonster = (intoPlayer[monsterHrid] ??= {});
                    for (const [key, kills] of Object.entries(buckets)) {
                        intoMonster[key] = (intoMonster[key] || 0) + kills;
                    }
                }
            }
        }
        if (r.dungeonQtyStates) {
            if (!merged.dungeonQtyStates) merged.dungeonQtyStates = {};
            for (const [playerHrid, buckets] of Object.entries(r.dungeonQtyStates)) {
                const intoPlayer = (merged.dungeonQtyStates[playerHrid] ??= {});
                for (const [key, count] of Object.entries(buckets)) {
                    intoPlayer[key] = (intoPlayer[key] || 0) + count;
                }
            }
        }

        // Task-credited kills (per task monster). The chunks were each given a
        // slice of the remaining count, so summing them gives the run's totals.
        if (r.taskDamageKills) {
            if (!merged.taskDamageKills) merged.taskDamageKills = {};
            for (const [hrid, tally] of Object.entries(r.taskDamageKills)) {
                const into = (merged.taskDamageKills[hrid] ??= { onTask: 0, offTask: 0 });
                into.onTask += tally.onTask || 0;
                into.offTask += tally.offTask || 0;
            }
        }

        // Experience gained (per player → per skill)
        for (const [playerHrid, skills] of Object.entries(r.experienceGained)) {
            if (!merged.experienceGained[playerHrid]) {
                merged.experienceGained[playerHrid] = {};
            }
            for (const [skill, amount] of Object.entries(skills)) {
                merged.experienceGained[playerHrid][skill] = (merged.experienceGained[playerHrid][skill] || 0) + amount;
            }
        }

        // Consumables used (per player → per item)
        for (const [playerHrid, items] of Object.entries(r.consumablesUsed)) {
            if (!merged.consumablesUsed[playerHrid]) {
                merged.consumablesUsed[playerHrid] = {};
            }
            for (const [itemHrid, count] of Object.entries(items)) {
                merged.consumablesUsed[playerHrid][itemHrid] =
                    (merged.consumablesUsed[playerHrid][itemHrid] || 0) + count;
            }
        }

        // Mana used (per player → per ability)
        if (r.manaUsed) {
            if (!merged.manaUsed) merged.manaUsed = {};
            for (const [playerHrid, abilities] of Object.entries(r.manaUsed)) {
                if (!merged.manaUsed[playerHrid]) merged.manaUsed[playerHrid] = {};
                for (const [abilityHrid, amount] of Object.entries(abilities)) {
                    merged.manaUsed[playerHrid][abilityHrid] = (merged.manaUsed[playerHrid][abilityHrid] || 0) + amount;
                }
            }
        }

        // Trigger reads (per player → per ability or item)
        if (r.triggerChecks) {
            if (!merged.triggerChecks) merged.triggerChecks = {};
            for (const [playerHrid, slots] of Object.entries(r.triggerChecks)) {
                if (!merged.triggerChecks[playerHrid]) merged.triggerChecks[playerHrid] = {};
                for (const [hrid, count] of Object.entries(slots)) {
                    merged.triggerChecks[playerHrid][hrid] = (merged.triggerChecks[playerHrid][hrid] || 0) + count;
                }
            }
        }

        // Hitpoints gained/spent (per unit → per source)
        for (const field of ['hitpointsGained', 'manapointsGained', 'hitpointsSpent']) {
            if (r[field]) {
                if (!merged[field]) merged[field] = {};
                for (const [unitHrid, sources] of Object.entries(r[field])) {
                    if (!merged[field][unitHrid]) merged[field][unitHrid] = {};
                    for (const [source, amount] of Object.entries(sources)) {
                        merged[field][unitHrid][source] = (merged[field][unitHrid][source] || 0) + amount;
                    }
                }
            }
        }

        // Attacks (per source → per target → per ability)
        if (r.attacks) {
            if (!merged.attacks) merged.attacks = {};
            for (const [sourceHrid, targets] of Object.entries(r.attacks)) {
                if (!merged.attacks[sourceHrid]) merged.attacks[sourceHrid] = {};
                for (const [targetHrid, abilities] of Object.entries(targets)) {
                    if (!merged.attacks[sourceHrid][targetHrid]) {
                        merged.attacks[sourceHrid][targetHrid] = {};
                    }
                    for (const [abilityName, stats] of Object.entries(abilities)) {
                        if (!merged.attacks[sourceHrid][targetHrid][abilityName]) {
                            merged.attacks[sourceHrid][targetHrid][abilityName] = {};
                        }
                        const mergedStats = merged.attacks[sourceHrid][targetHrid][abilityName];
                        // Keys are damage values or 'miss' (see SimResult.addAttack), not 'hit'
                        for (const [hitKey, count] of Object.entries(stats)) {
                            mergedStats[hitKey] = (mergedStats[hitKey] || 0) + count;
                        }
                    }
                }
            }
        }

        // Landed crits (per source, summed)
        if (r.crits) {
            if (!merged.crits) merged.crits = {};
            for (const [sourceHrid, count] of Object.entries(r.crits)) {
                merged.crits[sourceHrid] = (merged.crits[sourceHrid] || 0) + count;
            }
        }

        // Mana run out (OR across chunks — if any chunk went OOM, mark as true)
        if (r.playerRanOutOfMana) {
            if (!merged.playerRanOutOfMana) merged.playerRanOutOfMana = {};
            for (const [playerHrid, ranOut] of Object.entries(r.playerRanOutOfMana)) {
                merged.playerRanOutOfMana[playerHrid] = merged.playerRanOutOfMana[playerHrid] || ranOut;
            }
        }

        // Casts made and refused for mana (per player, summed)
        for (const field of ['manaCastsMade', 'manaCastsRefused']) {
            if (r[field]) {
                if (!merged[field]) merged[field] = {};
                for (const [playerHrid, count] of Object.entries(r[field])) {
                    merged[field][playerHrid] = (merged[field][playerHrid] || 0) + count;
                }
            }
        }

        // Casts per ability (per player → per ability, summed)
        if (r.abilityCasts) {
            if (!merged.abilityCasts) merged.abilityCasts = {};
            for (const [playerHrid, abilities] of Object.entries(r.abilityCasts)) {
                if (!merged.abilityCasts[playerHrid]) merged.abilityCasts[playerHrid] = {};
                for (const [abilityHrid, count] of Object.entries(abilities)) {
                    merged.abilityCasts[playerHrid][abilityHrid] =
                        (merged.abilityCasts[playerHrid][abilityHrid] || 0) + count;
                }
            }
        }

        // Mana run out time (sum closed OOM windows; close any still-open window at chunk boundary)
        if (r.playerRanOutOfManaTime) {
            if (!merged.playerRanOutOfManaTime) merged.playerRanOutOfManaTime = {};
            for (const [playerHrid, stat] of Object.entries(r.playerRanOutOfManaTime)) {
                const openWindow = stat.isOutOfMana ? r.simulatedTime - stat.startTimeForOutOfMana : 0;
                const chunkTotal = stat.totalTimeForOutOfMana + openWindow;
                if (!merged.playerRanOutOfManaTime[playerHrid]) {
                    merged.playerRanOutOfManaTime[playerHrid] = {
                        isOutOfMana: false,
                        startTimeForOutOfMana: 0,
                        totalTimeForOutOfMana: 0,
                    };
                }
                merged.playerRanOutOfManaTime[playerHrid].totalTimeForOutOfMana += chunkTotal;
            }
        }

        // Debuff on level gap — constant per player, just take the value from any chunk
        if (r.debuffOnLevelGap) {
            if (!merged.debuffOnLevelGap) merged.debuffOnLevelGap = {};
            for (const [playerHrid, debuff] of Object.entries(r.debuffOnLevelGap)) {
                merged.debuffOnLevelGap[playerHrid] = debuff;
            }
        }

        // Warnings — the union, not the sum: every chunk of the same fight meets
        // the same unknown mechanic, and the reader wants it named once
        if (r.warnings?.length) {
            if (!merged.warnings) merged.warnings = [];
            for (const warning of r.warnings) {
                if (!merged.warnings.includes(warning)) merged.warnings.push(warning);
            }
        }

        // Wipe events — collect up to 20 across all chunks
        if (r.wipeEvents && r.wipeEvents.length > 0) {
            if (!merged.wipeEvents) merged.wipeEvents = [];
            for (const event of r.wipeEvents) {
                if (merged.wipeEvents.length < 20) merged.wipeEvents.push(event);
            }
        }

        // HP/MP series: `merged` starts as a clone of the first worker's result, so
        // its `hpMpSeries` is kept as is. The series is a per-minute picture of one
        // worker's run; concatenating chunks would splice unrelated timelines, and
        // one worker's run is a fair sample of the rest. Deliberately not merged.

        // Dungeon stats
        if (r.isDungeon) {
            merged.dungeonsCompleted = (merged.dungeonsCompleted || 0) + (r.dungeonsCompleted || 0);
            merged.dungeonsFailed = (merged.dungeonsFailed || 0) + (r.dungeonsFailed || 0);
            merged.maxWaveReached = Math.max(merged.maxWaveReached || 0, r.maxWaveReached || 0);
            // Clean clear-time pairs are per-chunk; summing both parts keeps the
            // pooled average an interval-weighted mean across chunks. A chunk
            // boundary breaks a pair, as a session boundary does in the tracker.
            merged.dungeonCleanClearTimeTotal =
                (merged.dungeonCleanClearTimeTotal || 0) + (r.dungeonCleanClearTimeTotal || 0);
            merged.dungeonCleanClearCount = (merged.dungeonCleanClearCount || 0) + (r.dungeonCleanClearCount || 0);
        }

        // Simulated time
        merged.simulatedTime = (merged.simulatedTime || 0) + (r.simulatedTime || 0);

        // Time chunks: each worker's run in order after the one before, so chunk i of one merged run covers the
        // same worker's same window as chunk i of another run split the same way. A worker without chunks (a
        // result from before they existed) leaves the merge without any: a partial list would not add up to the run
        if (Array.isArray(merged.timeChunks) && Array.isArray(r.timeChunks)) {
            merged.timeChunks = merged.timeChunks.concat(r.timeChunks.map((chunk) => structuredClone(chunk)));
        } else {
            merged.timeChunks = null;
        }

        // Total damage dealt per source
        if (r.totalDamageDealt) {
            if (!merged.totalDamageDealt) merged.totalDamageDealt = {};
            for (const [hrid, damage] of Object.entries(r.totalDamageDealt)) {
                merged.totalDamageDealt[hrid] = (merged.totalDamageDealt[hrid] || 0) + damage;
            }
        }

        // Damage credited to the teammates who raised it: raw sums, dropped like the times below when a chunk has none
        if (merged.damageHelped && r.damageHelped) {
            for (const [dealer, helpers] of Object.entries(r.damageHelped)) {
                const into = (merged.damageHelped[dealer] ??= {});
                for (const [helper, damage] of Object.entries(helpers)) into[helper] = (into[helper] || 0) + damage;
            }
        } else {
            merged.damageHelped = null;
        }

        // Time hurt and dead per player: raw sim-ns, so the shares read off them are of the whole run. A chunk
        // without them would leave a sum short of the run it is divided by, so the merge then carries none
        if (merged.lowHealthTime && r.lowHealthTime) {
            for (const [playerHrid, times] of Object.entries(r.lowHealthTime)) {
                const into = (merged.lowHealthTime[playerHrid] ??= {});
                for (const [key, ns] of Object.entries(times)) into[key] = (into[key] || 0) + ns;
            }
        } else {
            merged.lowHealthTime = null;
        }

        // Time spent alive
        if (r.timeSpentAlive) {
            if (!merged.timeSpentAlive) merged.timeSpentAlive = [];
            for (const entry of r.timeSpentAlive) {
                const existing = merged.timeSpentAlive.find((e) => e.name === entry.name);
                if (existing) {
                    existing.timeSpentAlive += entry.timeSpentAlive;
                    existing.count += entry.count;
                } else {
                    merged.timeSpentAlive.push({ ...entry });
                }
            }
        }

        // Per-wave first-hit windup, summed the same way
        if (r.waveFirstHit) {
            if (!merged.waveFirstHit) merged.waveFirstHit = [];
            for (const entry of r.waveFirstHit) {
                const existing = merged.waveFirstHit.find((e) => e.name === entry.name);
                if (existing) {
                    existing.total += entry.total;
                    existing.count += entry.count;
                } else {
                    merged.waveFirstHit.push({ ...entry });
                }
            }
        }
    }

    return merged;
}

/**
 * Share each player's remaining task kills out across the chunks of a split run.
 *
 * A long run is simulated as several independent chunks in parallel, and each
 * worker starts from the DTOs it is handed. Give every chunk the whole
 * remaining count and a four-way split pays the task bonus four times over —
 * each chunk finishing "the" task on its own. Splitting the count in proportion
 * to each chunk's hours keeps the run's total task-credited kills right, which
 * is the quantity the numbers are derived from; only the exact moment the bonus
 * stops is approximate, and it is approximate in the same way the chunking
 * already is.
 *
 * The parts are floored and the remainder rides on the last chunk, so they sum
 * to exactly the original count.
 *
 * @param {Array<Object>} playerDTOs - The run's player DTOs
 * @param {string} taskDamageMode - The run's mode; only perMonster counts kills
 * @param {Array<number>} chunks - Hours per chunk
 * @param {number} index - Which chunk this is
 * @returns {Array<Object>} DTOs for that chunk (the originals when nothing splits)
 */
export function splitTaskRemaining(playerDTOs, taskDamageMode, chunks, index) {
    if (taskDamageMode !== TASK_DAMAGE_PER_MONSTER || chunks.length < 2) return playerDTOs;

    const totalHours = chunks.reduce((sum, h) => sum + h, 0);
    if (!(totalHours > 0)) return playerDTOs;
    const isLast = index === chunks.length - 1;

    return (playerDTOs || []).map((dto) => {
        const remaining = dto?.taskMonsterRemaining;
        if (!remaining || Object.keys(remaining).length === 0) return dto;

        const share = {};
        for (const [hrid, count] of Object.entries(remaining)) {
            const total = Number(count) || 0;
            if (isLast) {
                let given = 0;
                for (let i = 0; i < chunks.length - 1; i++) {
                    given += Math.floor((total * chunks[i]) / totalHours);
                }
                share[hrid] = Math.max(total - given, 0);
            } else {
                share[hrid] = Math.floor((total * chunks[index]) / totalHours);
            }
        }
        return { ...dto, taskMonsterRemaining: share };
    });
}

/**
 * Run a combat simulation, parallelized across multiple Workers when beneficial.
 * @param {Object} params
 * @param {Object} params.gameData - Game data maps from buildGameDataPayload()
 * @param {Array<Object>} params.playerDTOs - Player DTOs from buildAllPlayerDTOs()
 * @param {string} params.zoneHrid - Zone HRID
 * @param {number} params.difficultyTier - Difficulty tier (0+)
 * @param {number} params.hours - Hours to simulate
 * @param {Object} params.communityBuffs - { mooPass, comExp, comDrop }
 * @param {number} [params.seed] - RNG seed. Two runs sharing a seed draw the same
 *   random numbers, so comparing them measures the change instead of sampling
 *   noise. Omit for an independent random sample (the default).
 * @param {string} [params.taskDamageMode] - How the run models `taskDamage`:
 *   `off` (the default — nowhere), `perMonster` (only against monsters each
 *   player DTO's own `taskMonsterHrids` names) or `everyFight` (every fight
 *   counts, for a spawn table already narrowed to one task monster). See
 *   engine/task-damage-mode.js.
 * @param {boolean} [params.isTaskFight] - The old boolean form of the above;
 *   `true` still means `everyFight`.
 * @param {number} [params.playerRespawnSeconds] - How long a dead player waits to
 *   respawn in an open zone. Omit for the engine's own (the live server's 150 s). When given, the respawn
 *   also keeps the player's buffs (the test server's rule).
 * @param {boolean} [params.creditDamage] - Also record who caused each hit's damage (`damageHelped`, the Effective DPS
 *   row). Off by default, for its few percent of run time: pass true for a result a player is shown in full.
 * @param {Function} [onProgress] - Called with (percent: 0-100)
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Stops this run's chunks. A run with a signal belongs to its owner: another
 *   run starting (`cancelActiveSimulations`) leaves it alone, and the owner aborts it on its own teardown
 * @returns {Promise<Object>} Merged SimResult
 */
export async function runSimulation(params, onProgress, { preempt = true, workers = 0, signal = null } = {}) {
    const { gameData, playerDTOs, zoneHrid, difficultyTier, hours, communityBuffs, seed } = params;
    const taskDamageMode = normalizeTaskDamageMode(params.taskDamageMode ?? params.isTaskFight);

    // Guild buffs are not folded in here: the worker reads each player DTO's
    // own guildCombatBuffs, so party members keep their own guild's bonuses
    const extraBuffs = buildExtraBuffs(communityBuffs);
    const ONE_HOUR_NS = 3600 * 1e9;

    // A new run started from the UI replaces whatever was running — that is what
    // makes clicking Simulate twice do the obvious thing. An analysis running
    // its own batch must opt out: preempting here would have each of its
    // simulations kill the one before it, which is not a race so much as a
    // guarantee of failure.
    //
    // Only the running chunks go. The run about to start wants a worker holding
    // this very game data, and the idle pool is full of them — draining it here
    // would have every repeated Simulate click start cold.
    if (preempt) cancelActiveSimulations();

    // Determine worker count. A caller running a batch of simulations pins this
    // to one: splitting each run across the whole budget makes every candidate
    // pay the worker startup and the game-data clone four times over, and
    // measured against a queue of one-worker runs it is 1.1× to 3.3× slower —
    // worst when the runs are short, never better at any length.
    const plannedWorkers = workers > 0 ? Math.max(1, Math.floor(workers)) : plannedWorkerCount(hours);

    // Split hours across workers. The chunks must sum to exactly `hours`:
    // handing out whole hours and rounding the leftover up gave a half-hour run
    // a full simulated hour, and every rate a caller derived by dividing by the
    // hours it asked for came out low by the same factor.
    const baseHours = Math.floor(hours / plannedWorkers);
    let leftover = hours - baseHours * plannedWorkers;

    const chunks = [];
    for (let i = 0; i < plannedWorkers; i++) {
        let chunkHours = baseHours;
        if (i < plannedWorkers - 1) {
            // Whole hours first, so the chunks stay as even as they can be...
            const extra = Math.min(1, Math.floor(leftover));
            chunkHours += extra;
            leftover -= extra;
        } else {
            // ...and whatever fraction is left rides on the last chunk.
            chunkHours += leftover;
            leftover = 0;
        }
        if (chunkHours > 0) chunks.push(chunkHours);
    }
    if (chunks.length === 0) chunks.push(hours);

    const workerCount = chunks.length;

    // Track per-worker progress
    const workerProgress = new Array(workerCount).fill(0);
    const reportProgress = () => {
        if (!onProgress) return;
        const totalPercent = Math.round(workerProgress.reduce((sum, p) => sum + p, 0) / workerCount);
        onProgress(totalPercent);
    };

    // One chunk failing loses the run, so the others are stopped with it: left alone they would keep their
    // workers busy, and keep reporting progress, for a run that has already ended
    const run = new AbortController();
    const stopRun = () => run.abort();
    if (signal?.aborted) stopRun();
    signal?.addEventListener('abort', stopRun, { once: true });

    // Launch all workers in parallel
    const promises = chunks.map((chunkHours, i) => {
        const taskId = ++taskIdCounter;
        const message = {
            type: 'start_simulation',
            taskId,
            gameData,
            playerDTOs: splitTaskRemaining(playerDTOs, taskDamageMode, chunks, i),
            zoneHrid,
            difficultyTier,
            simulationTimeLimit: chunkHours * ONE_HOUR_NS,
            extraBuffs,
            taskDamageMode,
            playerRespawnSeconds: params.playerRespawnSeconds,
            creditDamage: params.creditDamage === true,
            // Each chunk needs its own stream or all four would replay the same
            // fights, but chunk N must match across compared runs — so the
            // per-chunk seed is derived from (seed, index), not randomized.
            seed: deriveSeed(seed, i),
        };

        return runWorkerChunk(
            message,
            (percent) => {
                workerProgress[i] = percent;
                reportProgress();
            },
            // Only the caller's own signal makes a chunk its owner's, out of the shared cancels' reach
            { signal: run.signal, scoped: Boolean(signal) }
        );
    });

    let results;
    try {
        results = await Promise.all(promises);
    } catch (error) {
        stopRun();
        throw error;
    } finally {
        signal?.removeEventListener('abort', stopRun);
    }

    if (onProgress) onProgress(100);

    return mergeSimResults(results);
}

/**
 * Build labyrinth crate buff arrays from crate item HRIDs.
 * @param {string[]} crateHrids - Array of crate item HRIDs (e.g., ['/items/expert_coffee_crate'])
 * @param {Object} gameData - Game data containing labyrinthCrateDetailMap
 * @returns {Array<Object>} Buff objects compatible with zoneBuffs
 */
export function buildCrateBuffs(crateHrids, gameData) {
    if (!crateHrids || crateHrids.length === 0) return [];

    const crateMap = gameData.labyrinthCrateDetailMap;
    if (!crateMap) return [];

    let buffs = [];
    for (const hrid of crateHrids) {
        if (crateMap[hrid]) {
            buffs = buffs.concat(crateMap[hrid]);
        }
    }
    return buffs;
}

/**
 * Run a labyrinth simulation.
 * @param {Object} params
 * @param {Object} params.gameData - Game data maps from buildGameDataPayload()
 * @param {Array<Object>} params.playerDTOs - Player DTOs from buildAllPlayerDTOs()
 * @param {string} params.zoneHrid - Zone HRID (used for SimResult context; any combat zone works)
 * @param {string} params.monsterHrid - Labyrinth monster HRID
 * @param {number} params.roomLevel - Room level (scales monster stats)
 * @param {string[]} params.crates - Crate item HRIDs
 * @param {number} params.hours - Hours to simulate
 * @param {Object} params.communityBuffs - { mooPass, comExp, comDrop }
 * @param {number} [params.seed] - RNG seed shared by runs being compared; omit for
 *   an independent random sample (the default).
 * @param {string} [params.taskDamageMode] - How the run models `taskDamage`;
 *   `off` by default, and normally correct off here: a labyrinth monster is not
 *   a task monster, so `perMonster` would pay nothing either. Exposed so the lab
 *   panel can say otherwise. The old `isTaskFight` boolean is still accepted.
 * @param {boolean} [params.fullAbilities] - Build the monster with its full
 *   ability kit. ON by default: a tier-0 subset monster drops its stun/shred/
 *   self-buff kit and the sim over-predicts clears. Pass false only for a
 *   deliberate tier-0 diagnostic.
 * @param {Function} [onProgress] - Called with (percent: 0-100)
 * @returns {Promise<Object>} SimResult with labyrinth fields
 */
export async function runLabyrinthSimulation(params, onProgress) {
    const {
        gameData,
        playerDTOs,
        zoneHrid,
        monsterHrid,
        roomLevel,
        crates,
        hours,
        precision,
        liveState,
        communityBuffs,
        labyrinthCombatBuffs,
        seed,
        isTaskFight,
        taskDamageMode,
        fullAbilities,
        zone,
    } = params;

    // Guild buffs are not folded in here: the worker reads each player DTO's
    // own guildCombatBuffs, so party members keep their own guild's bonuses
    const extraBuffs = [...buildExtraBuffs(communityBuffs), ...(labyrinthCombatBuffs || [])];
    const ONE_HOUR_NS = 3600 * 1e9;

    // Unlike runSimulation, labyrinth sims do NOT preempt other runs: each has
    // its own worker, and several background consumers run concurrently (tile
    // badge sims fire on every room switch while skip-recommendation searches
    // are in flight — cancelling here killed the other side's sim mid-run).
    // Explicit Stop buttons still cancel every run in flight, via
    // cancelActiveSimulations().
    const taskId = ++taskIdCounter;
    const message = {
        type: 'start_simulation',
        taskId,
        gameData,
        playerDTOs,
        zoneHrid: zone?.hrid || zoneHrid,
        difficultyTier: zone ? Number(zone.tier) || 0 : 0,
        simulationTimeLimit: hours * ONE_HOUR_NS,
        extraBuffs,
        taskDamageMode: normalizeTaskDamageMode(taskDamageMode ?? isTaskFight),
        labyrinth: {
            monsterHrid,
            roomLevel,
            // An isolated fight against this one zone monster, at its zone
            // tier, with the player's consumables and zone buffs (see Labyrinth)
            ...(zone ? { zoneFight: true, difficultyTier: Number(zone.tier) || 0 } : {}),
            crates: crates || [],
            // Replays a fight in progress instead of starting each encounter
            // clean, for a conditional "will I clear from here" estimate
            liveState: liveState || null,
            // Full ability kit by default (see Monster): the tier-0 subset
            // drops the stun/shred/self-buff kit and over-predicts clears. The
            // calibration replay verified full-kit reads closer to reality, so
            // an omitted flag means on; only an explicit false opts out.
            fullAbilities: fullAbilities !== false,
        },
        // Time is the ceiling; precision is what usually ends the run
        precision: precision || null,
        seed: deriveSeed(seed, 0),
    };

    const result = await runWorkerChunk(message, onProgress);

    if (onProgress) onProgress(100);

    return result;
}

/** A few fights, not one: one may not exercise every ability in the rotation. */
const BLIND_PROBE_FIGHTS = 5;

/**
 * Run a short blind labyrinth fight and return the buffs the sim applied to the
 * monster on its own — fed the build + level, never the monster's live buffs.
 * Uses the same worker path as a normal sim (no engine on the main thread), with
 * capture turned on for the run.
 *
 * @param {Object} params - Same shape as `runLabyrinthSimulation` params
 * @returns {Promise<Array<{uniqueHrid,typeHrid,ratioBoost,flatBoost}>>}
 */
export async function runBlindBuffProbe(params) {
    const {
        gameData,
        playerDTOs,
        zoneHrid,
        monsterHrid,
        roomLevel,
        crates,
        communityBuffs,
        labyrinthCombatBuffs,
        zone,
    } = params;
    const extraBuffs = [...buildExtraBuffs(communityBuffs), ...(labyrinthCombatBuffs || [])];
    const taskId = ++taskIdCounter;
    const message = {
        type: 'start_simulation',
        taskId,
        gameData,
        playerDTOs,
        zoneHrid: zone?.hrid || zoneHrid,
        difficultyTier: zone ? Number(zone.tier) || 0 : 0,
        // Time is not the stopping rule here — a fixed handful of fights is
        simulationTimeLimit: 3600 * 1e9,
        extraBuffs,
        taskDamageMode: TASK_DAMAGE_OFF,
        captureBuffs: true,
        labyrinth: {
            monsterHrid,
            roomLevel,
            ...(zone ? { zoneFight: true, difficultyTier: Number(zone.tier) || 0 } : {}),
            crates: crates || [],
            liveState: null,
            // The full kit — self-buffs and debuff abilities are the whole point
            fullAbilities: true,
        },
        precision: { maxTrials: BLIND_PROBE_FIGHTS, minTrials: 1 },
        seed: deriveSeed(1, 0),
    };
    const result = await runWorkerChunk(message);
    return Array.isArray(result?.producedMonsterBuffs) ? result.producedMonsterBuffs : [];
}

/**
 * Run a minimal fight and return the sim player's resolved build at fight start
 * (persistent buffs folded, no transient combat buff) — for the monster-stat-
 * check "player build" diagnostic. Same worker path as a normal sim.
 *
 * With `playerCombatBuffs` the probe also returns a second build with those
 * buffs applied by the engine, so the panel can compare your live mid-fight
 * sheet against a sim player carrying the same effects.
 *
 * @param {Object} params - Same shape as `runLabyrinthSimulation` params, plus
 *   an optional `playerCombatBuffs` map in the engine's buff shape
 * @returns {Promise<{base: Object, buffed: Object|null}|null>} The player's
 *   `combatDetails` unbuffed and (when asked) buffed, or null
 */
export async function runPlayerStatProbe(params) {
    const {
        gameData,
        playerDTOs,
        zoneHrid,
        monsterHrid,
        roomLevel,
        crates,
        communityBuffs,
        labyrinthCombatBuffs,
        zone,
        playerCombatBuffs,
    } = params;
    const extraBuffs = [...buildExtraBuffs(communityBuffs), ...(labyrinthCombatBuffs || [])];
    const taskId = ++taskIdCounter;
    const message = {
        type: 'start_simulation',
        taskId,
        gameData,
        playerDTOs,
        zoneHrid: zone?.hrid || zoneHrid,
        difficultyTier: zone ? Number(zone.tier) || 0 : 0,
        simulationTimeLimit: 3600 * 1e9,
        extraBuffs,
        taskDamageMode: TASK_DAMAGE_OFF,
        capturePlayerDetails: true,
        playerCombatBuffs: playerCombatBuffs || null,
        labyrinth: {
            monsterHrid,
            roomLevel,
            ...(zone ? { zoneFight: true, difficultyTier: Number(zone.tier) || 0 } : {}),
            crates: crates || [],
            liveState: null,
            fullAbilities: true,
        },
        // One fight is enough — the build is snapshot at its start.
        precision: { maxTrials: 1, minTrials: 1 },
        seed: deriveSeed(1, 0),
    };
    const result = await runWorkerChunk(message);
    return result?.playerCombatDetails || null;
}

/**
 * Terminate the chunks running right now and reject their promises, leaving the
 * idle pool warm.
 *
 * This is the "stop this work, keep the machinery" half of cancelling. A run
 * being preempted by the next one - the Simulate button pressed twice, a Stop
 * followed by an edit and another Simulate - is about to want a worker holding
 * exactly the game data the idle ones already hold, and draining the pool there
 * made the pool useless for the case a user hits most.
 *
 * A terminated worker is dead, not idle: its wrapper is dropped rather than
 * released, because nothing can say what state a worker killed mid-run is in.
 *
 * Callers that must not leave a thread holding a copy of the game data - a
 * feature teardown, a character switch - want `cancelSimulation` instead.
 *
 * @param {Object} [options]
 * @param {boolean} [options.includeScoped=false] - Also stop chunks started with
 *   their own abort signal, which are otherwise left to the caller that owns them
 */
export function cancelActiveSimulations({ includeScoped = false } = {}) {
    // A chunk started with its own abort signal (a Trial Sim run) belongs to
    // its owner, which stops it through that signal. Starting a combat or lab
    // simulation here used to kill it as a side effect.
    const stops = (scoped) => includeScoped || !scoped;
    const running = activeWorkers.filter((wrapper) => stops(wrapper.scoped));
    activeWorkers = activeWorkers.filter((wrapper) => !stops(wrapper.scoped));
    for (const wrapper of running) {
        // The chunk's stall deadline goes with its worker: left armed it would
        // fire minutes later against a wrapper that was dropped here.
        wrapper.disarmStall?.();
        wrapper.worker.terminate();
    }

    const rejects = pendingRejects.filter((entry) => stops(entry.scoped));
    pendingRejects = pendingRejects.filter((entry) => !stops(entry.scoped));
    for (const { reject } of rejects) {
        reject(new Error('Cancelled'));
    }
}

/**
 * Terminate all simulation workers and reject pending promises.
 *
 * Idle workers go too. This is the safe default, and the name every caller that
 * has not thought about the distinction reaches for: a feature teardown and a
 * character switch must not leave a thread holding a copy of the game data - the
 * departing character's, in the switch case - so the next run builds fresh.
 *
 * Chunks started with their own abort signal keep running unless
 * `includeScoped` is set; their owner stops them on its own teardown and switch.
 * @param {Object} [options]
 * @param {boolean} [options.includeScoped=false] - Also stop signal-owned chunks
 */
export function cancelSimulation({ includeScoped = false } = {}) {
    cancelActiveSimulations({ includeScoped });
    terminateIdleWorkers();
}
