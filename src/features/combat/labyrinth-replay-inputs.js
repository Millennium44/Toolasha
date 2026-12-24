/** Saved room inputs, independent of unrelated loadouts and the current build. */
import { deriveObserved, MIN_LAB_FIGHTS } from './labyrinth-replay-check.js';
import { FINGERPRINT_VERSION } from './labyrinth-fingerprint.js';
import { leftOutCounts, splitByRules } from './labyrinth-rules.js';

/**
 * A recorded cohort needs at least this many fights before a replay is worth a sim.
 *
 * Saved builds made it possible to replay a cohort the current gear no longer
 * matches, which is a real gain — but it is not a reason to spend a full
 * simulation on a cohort that cannot say anything when it finishes. One fight
 * has no rate: every metric comes back `insufficient` and the diagnosis is the
 * sentence asking for more fights, after the worker has run for as long as the
 * stop rule allows. Three is where a cohort starts to be worth the sim, which
 * is the bar this had before saved builds arrived.
 *
 * Above this bar and below {@link MIN_LAB_FIGHTS} a cohort is *exploration*: the
 * comparison runs and is shown, flagged as exploratory, and no metric in it
 * states a verdict. Five clean fights is what this repo's combat validation
 * treats as the threshold for an accuracy verdict, and that is what
 * `compareMetric` already enforces per metric; the flag is so the panel says so
 * rather than leaving the reader to infer it from four `insufficient` rows.
 */
export const MIN_REPLAY_FIGHTS = 3;

/**
 * How many cohorts one Replay press may simulate.
 *
 * Each cohort is a full simulation, so this is what bounds a press. It caps
 * how many run, never which: with a selection in force the cap still holds and
 * the choice only decides which cohorts spend it — see
 * `labyrinth-replay-selection.js`.
 */
export const MAX_REPLAY_GROUPS = 3;

/** Copy plain simulation inputs at the fight boundary; never retain live references. */
export function copyReplayInputs(value) {
    if (
        value?.version !== 1 ||
        !value.playerDTO?.hrid ||
        !Array.isArray(value.crates) ||
        !Array.isArray(value.labyrinthCombatBuffs) ||
        typeof value.fullAbilities !== 'boolean' ||
        !value.communityBuffs ||
        typeof value.communityBuffs !== 'object'
    )
        return null;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

/** Stable equality for JSON inputs, without making object insertion order significant. */
function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.keys(value)
            .sort()
            .map((key) => [key, stable(value[key])])
    );
}

/**
 * Ignore fields the labyrinth engine does not use when comparing saved builds.
 *
 * Exported because the recorder interns saved inputs by this key: consecutive
 * fights in a run share a build exactly, and storing the whole build on each of
 * them multiplied the pool's size by fifteen. The key is the full canonical
 * string, never a hash — two builds that compare equal here are the same build
 * to the simulator, and nothing downstream can mistake one for another.
 *
 * @param {Object} inputs - Saved replay inputs, as {@link copyReplayInputs} returns
 * @returns {string} A canonical string equal for builds the engine cannot tell apart
 */
export function replayBuildKey(inputs) {
    return buildKey(inputs);
}

/**
 * The key a build had before scroll buffs were left out of it. Recordings exported by that
 * version carry ids derived from this key, so an import recognizes them by it and re-ids them.
 *
 * @param {Object} inputs - Saved replay inputs, as {@link copyReplayInputs} returns
 * @returns {string} The earlier canonical string
 */
export function legacyReplayBuildKey(inputs) {
    return buildKey(inputs, { keepScrollBuffs: true });
}

/** Ignore fields the labyrinth engine does not use when comparing saved builds. */
function buildKey(inputs, { keepScrollBuffs = false } = {}) {
    const playerDTO = { ...inputs.playerDTO };
    // The worker explicitly removes these in labyrinth mode; crate buffs replace them.
    delete playerDTO.food;
    delete playerDTO.drinks;
    // The worker clears scrolls for labyrinth fights too, so swapping one mid-session
    // must not split otherwise identical fights into separate cohorts.
    if (!keepScrollBuffs) delete playerDTO.scrollBuffs;
    // These support the skilling simulator or build editor. The combat worker
    // consumes neither tokenUpgrades nor these level maps: shared community
    // buffs arrive separately, and guildCombatBuffs already carries the resolved
    // combat effects. Keep those actual buffs in the key.
    delete playerDTO.tokenUpgrades;
    delete playerDTO.communityBuffLevels;
    delete playerDTO.guildShrineLevels;
    // Recorded labyrinth replays leave task damage off. Normal combat between
    // room visits can change task progress without changing the replayed build.
    delete playerDTO.taskMonsterHrids;
    delete playerDTO.taskMonsterRemaining;
    // Player.createFromDTO reads only the seven combat levels.
    for (const skill of [
        'woodcutting',
        'foraging',
        'milking',
        'cooking',
        'brewing',
        'cheesesmithing',
        'crafting',
        'tailoring',
        'alchemy',
        'enhancing',
    ])
        delete playerDTO[`${skill}Level`];
    return JSON.stringify(stable({ ...inputs, playerDTO }));
}

/**
 * A short, stable id for a build: derived from its own content, never its position.
 *
 * Lives beside {@link replayBuildKey} because that is its only input. Two
 * unrelated callers need it — the recorder interns saved builds under it, and
 * the replay cohort picker stores a choice against it — and both need the same
 * property: two internings of the same build agree, two different builds do
 * not, whichever side of the fold or the day they were taken on.
 *
 * The input is the FULL canonical key — never the 8-hex display hash from
 * {@link replayBuildSummary}, which is a label and short enough to collide.
 * Two independent 32-bit rolls plus the key's own length make a ~62-bit id over
 * inputs that are ~10 KB of JSON.
 *
 * @param {string} key - A full canonical build key from {@link replayBuildKey}
 * @returns {string} A stable id, about 20 bytes
 */
export function replayBuildIdFor(key) {
    const text = String(key);
    let h1 = 5381;
    let h2 = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = (Math.imul(h1, 33) ^ c) >>> 0;
        h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
    }
    return `b${h1.toString(36)}-${h2.toString(36)}-${text.length.toString(36)}`;
}

/**
 * A concise reference for matching a comparison to its saved build. The short
 * hash is only a display label; cohorts are keyed by the full key and a stored
 * replay-cohort choice by {@link replayBuildIdFor}, so a collision here costs a
 * mislabelled row and nothing more. Names come from the current game data.
 */
export function replayBuildSummary(inputs, itemDetailMap = {}) {
    const key = buildKey(inputs);
    let hash = 5381;
    for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 33) ^ key.charCodeAt(i)) >>> 0;
    const id = hash.toString(16).padStart(8, '0');
    const equipment = inputs.playerDTO.equipment;
    const weapon = equipment?.['/equipment_types/main_hand'] || equipment?.['/equipment_types/two_hand'];
    const name = weapon ? itemDetailMap?.[weapon.hrid]?.name || 'Equipped weapon' : 'Unarmed';
    const enhancement = Math.max(0, Math.floor(Number(weapon?.enhancementLevel) || 0));
    return { id, label: `Build ${id} · ${name}${enhancement > 0 ? ` +${enhancement}` : ''}` };
}

/**
 * Keep distinct recorded builds separate and explain every eligibility filter.
 *
 * A cohort under {@link MIN_REPLAY_FIGHTS} is not a candidate at all — its
 * fights are counted into `excluded.tooFew` so the panel can say how much is
 * waiting rather than dropping them silently. A cohort over that bar but under
 * {@link MIN_LAB_FIGHTS} is a candidate flagged `exploratory`.
 *
 * @param {Array<Object>} attempts - Recorded attempts, newest last
 * @param {string|null} [fingerprint] - The current build's fingerprint, which is
 *   what a record with no saved inputs has to match to be replayable at all
 * @param {Object} [rules] - `labyrinthRulesNow()`. The simulator plays by the rules now loaded, so a fight from
 *   other rules is counted into `excluded` and never compared. Every reader in the app passes it
 * @returns {{candidates: Array<{group: Object, inputs: Object|null, exploratory: boolean}>,
 *   excluded: Object}}
 */
export function replayCandidates(attempts, fingerprint, rules) {
    const cohorts = new Map();
    const byRules = rules
        ? splitByRules(attempts, rules)
        : { current: attempts, older: [], earlierVersion: [], unknown: [] };
    const excluded = {
        rules: leftOutCounts(byRules),
        build: 0,
        invalidSnapshot: 0,
        incomplete: 0,
        wounded: 0,
        unknown: 0,
        legacy: 0,
        tooFew: 0,
    };
    for (const attempt of byRules.current) {
        const inputs = copyReplayInputs(attempt.replayInputs);
        if (attempt.replayInputs && !inputs) {
            excluded.invalidSnapshot++;
            continue;
        }
        if (!inputs && (!fingerprint || attempt.fingerprint !== fingerprint)) {
            excluded.build++;
            continue;
        }
        const key = inputs ? buildKey(inputs) : 'legacy-current-build';
        if (!cohorts.has(key)) cohorts.set(key, { inputs, attempts: [] });
        cohorts.get(key).attempts.push(attempt);
    }
    const candidates = [];
    for (const cohort of cohorts.values()) {
        // Saved-input equality replaces global fingerprint equality. Its schema
        // is validated above, so an unrelated fingerprint migration is harmless.
        const observed = deriveObserved(
            cohort.inputs
                ? cohort.attempts.map((attempt) => ({ ...attempt, fingerprintVersion: FINGERPRINT_VERSION }))
                : cohort.attempts
        );
        excluded.incomplete += observed.droppedIncomplete;
        excluded.wounded += observed.droppedNotCleanStart;
        excluded.unknown += observed.droppedUnknownOutcome;
        excluded.legacy += observed.droppedLegacyFingerprint;
        for (const group of observed) {
            // A cohort that cannot support a rate is not worth a simulation: it
            // would run to its stop rule and come back with every metric
            // `insufficient`. Its fights are reported, not discarded — they keep
            // accumulating and the cohort becomes a candidate once it clears the bar.
            if (group.fights < MIN_REPLAY_FIGHTS) {
                excluded.tooFew += group.fights;
                continue;
            }
            candidates.push({ group, inputs: cohort.inputs, exploratory: group.fights < MIN_LAB_FIGHTS });
        }
    }
    candidates.sort((a, b) => b.group.fights - a.group.fights);
    return { candidates, excluded };
}
