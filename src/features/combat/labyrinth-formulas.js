/**
 * Labyrinth Formulas
 *
 * The game's own labyrinth arithmetic, in one place and free of state: the
 * room timings a skilling or enhancing attempt is measured against, the
 * upgrade steps, the grid size of a floor, what each kind of room pays, and
 * the throughput a room works out to once the walk to it is paid for.
 */

/**
 * Walking to a room, in seconds.
 *
 * A room costs the walk to it plus the time spent in it, and retries happen
 * where you already stand, so this is paid once per room however many attempts
 * it takes. Both the forecast (`roomXpPerHour` below) and the measurement
 * (`floorSummary` in labyrinth-room-logs.js) charge it, which is the only reason
 * the two experience-per-hour figures can be read side by side — they were one
 * second per room apart for a while, which is small per room and not small over
 * a floor of fast rooms.
 */
export const ROOM_TRAVEL_SECONDS = 1;

/** A labyrinth room runs for two minutes, however many attempts fit inside it */
export const ROOM_DURATION = 120;
export const BASE_SKILLING_TIME = 10;
export const BASE_ENHANCING_TIME = 8;
export const UPGRADE_STEP = 0.01;
/** Action speed an enhancing room gains for each level the character has above the room */
export const ENHANCING_SPEED_PER_LEVEL = 0.01;
export const UPGRADE_SUCCESS_STEP = 0.005;
export const UPGRADE_MAX_LEVEL = 12;

/**
 * One attempt's length in a skilling or enhancing room, in whole milliseconds, cut down as the server cuts it.
 *
 * Measured on the test server 2026-12-26: an enhancing room also gains 1% action speed for each level above the
 * room (8000 / (1 + speed + 0.71) = 3990 for Enhancing 100 in room 29); a skilling room does not.
 *
 * Not measured: a room above the character's level (taken as no bonus, never a penalty), any cap on the level
 * bonus (none applied), and whether the game counts the effective or the base level (effective is used, as the
 * success rate does).
 *
 * @param {boolean} isEnhancing - Enhancing room rather than a skilling one
 * @param {number} speedBonus - Summed action speed from gear, buffs and upgrades (0.25 is 25%)
 * @param {number} [levelsAbove] - Effective level less room level, the difference the success rate uses
 * @returns {number} Milliseconds
 */
export function roomActionMs(isEnhancing, speedBonus, levelsAbove = 0) {
    const base = (isEnhancing ? BASE_ENHANCING_TIME : BASE_SKILLING_TIME) * 1000;
    const levelSpeed = isEnhancing ? enhancingLevelSpeed(levelsAbove) : 0;
    // The epsilon keeps a quotient that is whole on paper from being cut a millisecond short by floating point
    return Math.floor(base / Math.max(0.05, 1 + speedBonus + levelSpeed) + 1e-6);
}

/**
 * The action speed an enhancing room takes from the level difference.
 * @param {number} levelsAbove - Effective level less room level
 * @returns {number} Ratio, 0 at or below the room's level
 */
export function enhancingLevelSpeed(levelsAbove) {
    return Math.max(0, Number(levelsAbove) || 0) * ENHANCING_SPEED_PER_LEVEL;
}

/**
 * How many attempts of that length a room holds.
 * @param {number} actionMs - From {@link roomActionMs}
 * @returns {number}
 */
export function roomAttempts(actionMs) {
    return Math.max(1, Math.floor((ROOM_DURATION * 1000) / actionMs));
}

/**
 * The gear a skilling room is fought in: the room's loadout, and the worn item in every slot the loadout leaves
 * empty. Measured on the test server 2026-12-26 (a worn Necklace of Speed counts under a loadout with no neck).
 * A two-handed piece and a one-handed piece never both stay: the loadout's choice clears the worn one.
 *
 * Another skill's worn tool is left out when `skillId` is given. Keys may be item locations or equipment types;
 * both maps must use the same kind.
 *
 * @param {Object} loadout - slot hrid -> item
 * @param {Object} worn - slot hrid -> item
 * @param {string|null} [skillId] - e.g. 'milking'
 * @returns {Object} A new slot hrid -> item object
 */
export function fillEmptySlotsFromWorn(loadout, worn, skillId = null) {
    const tail = (key) => key.slice(key.lastIndexOf('/') + 1);
    const filled = { ...loadout };
    const taken = new Set(Object.keys(filled).map(tail));
    const loadoutOneHand = taken.has('main_hand') || taken.has('off_hand');
    for (const [key, item] of Object.entries(worn || {})) {
        const slot = tail(key);
        if (taken.has(slot)) continue;
        if (slot === 'two_hand' && loadoutOneHand) continue;
        if ((slot === 'main_hand' || slot === 'off_hand') && taken.has('two_hand')) continue;
        if (skillId && slot.endsWith('_tool') && slot !== `${skillId}_tool`) continue;
        filled[key] = item;
    }
    return filled;
}

/**
 * How far either side of the character's own level the skip-threshold searches
 * look. Room level is `effectiveLevel + skip - 1`, so this is the whole range
 * of rooms a character could be sent to. Shared with the Lab Sim "Find Max"
 * search so the two answer the same question over the same window — Find Max
 * used to search a fixed 20–300, which stopped short for a high-level character
 * and wasted probes below the floor for a low-level one.
 *
 * 1000, not the 300 it used to be: a strong character cleared every room the
 * old window held, so the Recommend search returned its own clamp (+300)
 * dressed as an answer, and the automation table could never be auto-set past
 * it. The searches are binary, so tripling the window costs two extra probes.
 */
export const SKIP_THRESHOLD_RANGE = 1000;

/**
 * Clamp a labyrinth skilling/enhancing success rate to the game's bounds:
 * SkillingSuccessRate = MAX(5%, 0.80 * (1 + LevelBonus + Buffs)), capped at 100%
 * (test server since 2026-12-04: 0.70 * (1 + LevelBonus + ChallengeSuccess + Buffs); see utils/skilling-success.js)
 * @param {number} v - Raw success rate
 * @returns {number}
 */
export function clampSuccessChance(v) {
    return Math.min(1, Math.max(0.05, v));
}

/**
 * The side length of a floor's square room grid: GridSize = MIN(3 + Floor, 8).
 *
 * Only a fallback — the live grid's own width is authoritative and is used
 * whenever `roomData` has rows. This is for the moment before the first floor
 * payload lands, so nothing has to guess.
 *
 * @param {number} floor - Labyrinth floor number
 * @returns {number} Rooms per side, 0 below floor 1
 */
export function labyrinthGridSize(floor) {
    const f = Math.max(0, Math.floor(Number(floor) || 0));
    if (f < 1) return 0;
    return Math.min(3 + f, 8);
}

/** An item only the 2026-12-19 patch added */
const EXPLORER_PATCH_ITEM = '/items/explorers_compass';

/**
 * Whether the game data carries the 2026-12-19 Explorer patch, which set the floor exit's current rewards. It
 * reached the test server first and reaches live as a data change, so the data is the test rather than the host.
 * The 2026-12-18 patch's rule (exactly one chest) lasted a day on the test server and runs nowhere now.
 *
 * @param {Object|null|undefined} clientData - initClientData
 * @returns {boolean}
 */
export function hasExplorerPatch(clientData) {
    return Boolean(clientData?.itemDetailMap?.[EXPLORER_PATCH_ITEM]);
}

/**
 * Whether the game data carries the 2026-12-21 rune patch: Purity Runes exist and no longer come from the
 * Labyrinth Refinement Chest (the floor exit pays them from floor 8 instead). Data that lacks the rune item
 * altogether predates the runes, so it is not this patch.
 *
 * @param {Object|null|undefined} clientData - initClientData
 * @returns {boolean}
 */
export function hasExitPurityRunes(clientData) {
    if (!clientData?.itemDetailMap?.['/items/purity_rune']) return false;
    const chest = clientData.openableLootDropMap?.['/items/labyrinth_refinement_chest'];
    if (!Array.isArray(chest)) return false;
    return !chest.some((drop) => drop?.itemHrid === '/items/purity_rune');
}

/**
 * What a labyrinth room pays out, per the game's own drop tables.
 *
 * Three kinds of room pay, and they pay on entirely different schedules:
 *
 * - A **challenge** room (combat, skilling or enhancing) rolls one token at
 *   MIN(Floor×5%, 50%) and one Purdora's Box at MIN(Floor×1%, 10%). The box
 *   follows the room: a combat room drops the Combat box, everything else the
 *   Skilling box.
 * - A **treasure** room always pays MIN(Floor, 10) tokens, and rolls one box
 *   of *each* type at MIN(Floor×5%, 50%).
 * - The **floor exit** always pays 5×Floor tokens; from floor 4 it always
 *   pays both box types, averaging (Floor−3)/2 each; from floor 6 it always
 *   pays Refinement Chests, averaging (Floor−4)/2. Since the 2026-12-19 patch
 *   (`explorerPatch`) floor 6 and up also pay 5×(Floor−5)×(Floor−4)/2 bonus
 *   tokens, and the chests average 1+(Floor−6)/5.
 *
 * Returned as expected quantities so a caller can add them up or weight them
 * without caring which of the above was a chance and which was a count.
 *
 * @param {number} floor - Labyrinth floor number
 * @param {string} kind - 'combat' | 'skilling' | 'enhancing' | 'treasure' | 'exit'
 * @param {Object} [options]
 * @param {boolean} [options.explorerPatch] - The 2026-12-19 exit rule, from {@link hasExplorerPatch}
 * @param {boolean} [options.purityRunes] - The 2026-12-21 rule, from {@link hasExitPurityRunes}: the floor exit
 *   pays 2% × (Floor − 7) Purity Runes from floor 8
 * @returns {{tokens: number, skillingBoxes: number, combatBoxes: number, refinementChests: number, purityRunes: number}}
 */
export function labyrinthRoomRewards(floor, kind, { explorerPatch = false, purityRunes = false } = {}) {
    const f = Math.max(0, Math.floor(Number(floor) || 0));
    const rewards = { tokens: 0, skillingBoxes: 0, combatBoxes: 0, refinementChests: 0, purityRunes: 0 };
    if (f < 1) return rewards;

    if (kind === 'treasure') {
        rewards.tokens = Math.min(f, 10);
        const boxChance = Math.min(f * 0.05, 0.5);
        rewards.skillingBoxes = boxChance;
        rewards.combatBoxes = boxChance;
        return rewards;
    }

    if (kind === 'exit') {
        rewards.tokens = 5 * f;
        if (f >= 4) {
            const boxes = (f - 3) / 2;
            rewards.skillingBoxes = boxes;
            rewards.combatBoxes = boxes;
        }
        if (f >= 6) {
            rewards.refinementChests = explorerPatch ? 1 + (f - 6) / 5 : (f - 4) / 2;
            if (explorerPatch) rewards.tokens += (5 * (f - 5) * (f - 4)) / 2;
        }
        if (purityRunes && f >= 8) rewards.purityRunes = 0.02 * (f - 7);
        return rewards;
    }

    rewards.tokens = Math.min(f * 0.05, 0.5);
    const boxChance = Math.min(f * 0.01, 0.1);
    if (kind === 'combat') rewards.combatBoxes = boxChance;
    else rewards.skillingBoxes = boxChance;
    return rewards;
}

/**
 * A room's experience per hour, once the walk to it is paid for.
 *
 * Charged once per room rather than once per attempt: back-to-back retries
 * happen where you are already standing, so failing a room five times still
 * only involves walking to it once. `expectedSeconds` covers the attempts
 * themselves, which is why the two are separate terms.
 *
 * Shared by fights and skilling rooms so their figures can be read side by
 * side. They were computed differently for a while, and two numbers in one
 * panel measuring different things is worse than either convention.
 *
 * @param {number} xpPerRoom - What clearing the room awards
 * @param {number} expectedSeconds - Expected time in the room to get one clear
 * @param {number} clearChance - 0..1
 * @returns {number} Experience per hour, 0 when the room is never cleared
 */
export function roomXpPerHour(xpPerRoom, expectedSeconds, clearChance) {
    if (!(xpPerRoom > 0) || !(clearChance > 0)) return 0;
    if (!Number.isFinite(expectedSeconds) || expectedSeconds <= 0) return 0;
    return (xpPerRoom * 3600) / (expectedSeconds + ROOM_TRAVEL_SECONDS);
}

/**
 * What a skilling room pays: `roomLevel x 50 x (1 + Wisdom) x (1 + Action Experience)`, the game's
 * `calcActionExperienceMultiplier` (measured against five rooms, issue #1247). `actionExperienceBonus` is 0 on
 * live, where the `<skill>Experience` stat is still added into Wisdom, so the second factor is 1 there.
 *
 * @param {number} roomLevel - The room's level
 * @param {{experienceBonus?: number, actionExperienceBonus?: number}} metrics - Skilling metrics
 * @returns {number} Experience for one clear
 */
export function skillingRoomXp(roomLevel, metrics) {
    return roomLevel * 50 * (1 + (metrics?.experienceBonus || 0)) * (1 + (metrics?.actionExperienceBonus || 0));
}

/**
 * Room levels one floor spans. Floor 1 runs 20-40 and every floor adds 20, so
 * floor N covers 20N to 20N + 20.
 *
 * From the game's own in-game labyrinth guide, which states the bands and the
 * grid sizes together. The grid half of that page — floor 1 is 4x4, floor 2
 * 5x5, floor 3 6x6, floor 4 7x7, floor 5 and beyond 8x8 — reproduces
 * `labyrinthGridSize` above exactly, which is independent corroboration that
 * the level half is being read off the right source.
 *
 * Bands meet rather than tile: level 40 is both the top of floor 1 and the
 * bottom of floor 2. `labyrinthFloorForLevel` resolves that consistently by
 * asking which floors a level covers *completely*.
 */
export const LEVELS_PER_FLOOR = 20;

/**
 * The room levels a floor spans.
 * @param {number} floor - Labyrinth floor number
 * @returns {{minLevel: number, maxLevel: number}|null} Null below floor 1
 */
export function labyrinthFloorLevelBand(floor) {
    const f = Math.max(0, Math.floor(Number(floor) || 0));
    if (f < 1) return null;
    return { minLevel: LEVELS_PER_FLOOR * f, maxLevel: LEVELS_PER_FLOOR * (f + 1) };
}

/** Room level up to which a shroud never fails, by tier; from the item texts, not measured */
const SHROUD_SAFE_LEVEL = Object.freeze({ basic: 50, advanced: 100, expert: Infinity });
const SHROUD_FAIL_PER_LEVEL = 0.02;

/**
 * The chance a shroud fails on a room, as the item texts put it. Whether a failed shroud is spent is not known.
 * @param {'basic'|'advanced'|'expert'} tier
 * @param {number} roomLevel
 * @returns {number|null} 0 to 1; null for a tier that is not known
 */
export function shroudFailChance(tier, roomLevel) {
    const safe = SHROUD_SAFE_LEVEL[tier];
    if (safe === undefined || !Number.isFinite(roomLevel)) return null;
    return Math.min(1, Math.max(0, roomLevel - safe) * SHROUD_FAIL_PER_LEVEL);
}

/**
 * The room level that clearing a floor actually demands: the top of its band.
 *
 * A floor you cannot finish is a floor you have not got — the exit sits at the
 * far corner of the grid, so the deepest room on the floor is on the way to it,
 * not an optional detour. This is deliberately not the floor's average or
 * median room.
 *
 * @param {number} floor - Labyrinth floor number
 * @returns {number} Room level, 0 below floor 1
 */
export function labyrinthFloorClearLevel(floor) {
    return labyrinthFloorLevelBand(floor)?.maxLevel ?? 0;
}

/**
 * The deepest floor a character clearing up to `level` gets all the way through.
 *
 * The inverse of `labyrinthFloorClearLevel`: clearing level 40 finishes floor 1,
 * and level 39 finishes none of it, because the room one short of the exit is
 * still a room between you and the exit.
 *
 * @param {number} level - Highest room level cleared
 * @returns {number} Floor number, 0 when not even floor 1 is finished
 */
export function labyrinthFloorForLevel(level) {
    const l = Math.max(0, Math.floor(Number(level) || 0));
    return Math.max(0, Math.floor(l / LEVELS_PER_FLOOR) - 1);
}
