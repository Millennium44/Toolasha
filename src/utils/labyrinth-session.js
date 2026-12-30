/**
 * Holding a labyrinth run as one session.
 *
 * The damage and damage-taken trackers key a session on the roster plus
 * `combatStartTime` (`sessionKeyFor` in each), because the same party starting
 * a new zone is a new run. Inside a labyrinth that rule fires on every room:
 * each room is its own `combatStartTime`, so a run that should read as one
 * long farm instead resets its tables at every door.
 *
 * `labyrinth_updated` is the one message that already knows better — it names
 * the run with `startedAt` and says when it ends with `isActive`, the same
 * flag `labyrinth-room-logs.js` and `combat-battle-counter.js` already read.
 * This holds just enough of it to answer one question: while a run is active,
 * what session key should override the roster-based one.
 */

/**
 * A fresh tracker of whether a labyrinth run is active, and its key.
 * @returns {{active: boolean, key: string|null}}
 */
export function newLabyrinthSessionState() {
    return { active: false, key: null };
}

/**
 * Fold one `labyrinth_updated` message into the state.
 *
 * @param {Object} state - From `newLabyrinthSessionState`, mutated
 * @param {Object} data - The `labyrinth_updated` payload
 */
export function noteLabyrinthUpdate(state, data) {
    const labyrinth = data?.labyrinth;
    if (!labyrinth || labyrinth.isActive === false) {
        state.active = false;
        state.key = null;
        return;
    }
    state.active = true;
    // Recomputed on every update rather than latched on the first one: it is
    // read from the same field every room's message carries, so there is
    // nothing to preserve by not recomputing it, and no room in which
    // `startedAt` is expected to change while `isActive` stays true.
    state.key = `labyrinth|${labyrinthRunStamp(labyrinth.startedAt)}`;
}

/**
 * The session key a `new_battle` should use.
 *
 * @param {Object} state - From `newLabyrinthSessionState`
 * @param {string|null} fallbackKey - What the roster-based `sessionKeyFor` returned
 * @param {boolean} [inLabyrinthFight] - Whether the battle being named is a labyrinth room. A run stays
 *   open (`isActive` true) while the character fights a regular zone, and that zone is not part of it
 * @returns {string|null} The labyrinth key while a run is active and the fight is its own, else `fallbackKey`
 */
export function labyrinthSessionKey(state, fallbackKey, inLabyrinthFight = true) {
    return state?.active && state.key && inLabyrinthFight ? state.key : fallbackKey;
}

/**
 * The name a labyrinth run is known by, from its `startedAt` stamp.
 *
 * The server writes the stamp at two precisions: the message that opens a run
 * carries the in-memory nanosecond time (`...55.00649767Z`) and every later one
 * the stored millisecond time (`...55.006Z`). Keyed on the raw string, a run
 * became a different run on its third message, so the ledger filed a phantom
 * ended run, the trackers reset their session and the room log closed its room.
 * Epoch milliseconds are the same for both.
 *
 * @param {string|number|null|undefined} startedAt - The labyrinth payload's `startedAt`
 * @returns {string} The run's name, or '' when the payload has no stamp
 */
export function labyrinthRunStamp(startedAt) {
    if (startedAt === null || startedAt === undefined || startedAt === '') return '';
    const text = String(startedAt);
    // Date.parse truncates a sub-millisecond fraction, but the server ROUNDS to the millisecond it stores
    // (measured 2026-12-15: ...25.854633075Z in the opening message, ...25.855Z afterwards). Cut the fraction to
    // milliseconds, then add one when the next digit is 5 or more (half up); epoch arithmetic carries into the
    // next second on its own. A ±1 ms tolerance was rejected: it would make a genuine run one millisecond away
    // the same run, and merging two runs loses one, where a leftover twin is only a repeat.
    const match = /^(.*\.\d{3})(\d)\d*(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
    const ms = match ? Date.parse(`${match[1]}${match[3] ?? ''}`) + (Number(match[2]) >= 5 ? 1 : 0) : Date.parse(text);
    return Number.isFinite(ms) ? String(ms) : text;
}

/** What names a labyrinth run in the combat loot recorder's rows, followed by its stamp. Never reads as a date */
export const LABYRINTH_RUN_PREFIX = 'labyrinth|';

/**
 * The crates in force: the open run's own while one is open, else the ones picked for the next run.
 *
 * A run keeps the crates it was entered with, whatever the picker says afterwards. Its record stays in
 * `characterData.labyrinth` once it has ended, crates included, so it is read only while `isActive`.
 * (The login payload and data-manager name the record `labyrinth`; `characterLabyrinth` is the game's own
 * React prop and is never on `characterData`.)
 *
 * @param {Object|null} characterData - dataManager's `characterData`
 * @returns {{tea: string, coffee: string, food: string}} Crate hrids, '' for none
 */
export function labyrinthCratesInForce(characterData) {
    const run = characterData?.labyrinth?.isActive === true ? characterData.labyrinth : null;
    const picked = labyrinthPickedCrates(characterData);
    return {
        tea: run?.teaCrateItemHrid ?? picked.tea,
        coffee: run?.coffeeCrateItemHrid ?? picked.coffee,
        food: run?.foodCrateItemHrid ?? picked.food,
    };
}

/**
 * The crates picked now, which the next run will be entered with: the character's own setting, never an open or
 * finished run's record (a run keeps the crates it was entered with, and its record outlives it).
 * @param {Object|null} characterData - dataManager's `characterData`
 * @returns {{tea: string, coffee: string, food: string}} Crate hrids, '' for none picked
 */
export function labyrinthPickedCrates(characterData) {
    const setting = characterData?.characterSetting;
    return {
        tea: setting?.labyrinthTeaCrateHrid ?? '',
        coffee: setting?.labyrinthCoffeeCrateHrid ?? '',
        food: setting?.labyrinthFoodCrateHrid ?? '',
    };
}
