/**
 * What a build adds to a labyrinth combat room's experience.
 *
 * A cleared combat room pays `room level x 50 x (1 + wisdom) x (skill experience)`, the same award a zone kill's
 * experience goes through: wisdom from every source the character has, then each skill's own bonus (a charm's
 * "melee experience") on the share of the award that skill receives. The crates, the labyrinth experience upgrade
 * and the community buff are the run's, and the caller adds them; this answers for the rest, which is the build's:
 * gear, house rooms, guild, achievements and the Moo Pass.
 */

import { buildPlayerExtraBuffs } from './engine/extra-buffs.js';
import { getGameData, setGameData } from './engine/game-data.js';
import Player from './engine/player.js';
import { combatExperienceShares } from './engine/sim-result.js';

/** A build that adds nothing, and what an unreadable one counts as */
const NO_BONUS = Object.freeze({ wisdom: 0, skillMultiplier: 1 });

/**
 * A build's own experience bonuses, worked out by the simulator's player so they match a simulated fight's.
 *
 * @param {Object|null} playerDTO - The build, as the labyrinth sims take it
 * @param {Object|null} gameData - From `buildGameDataPayload()`
 * @returns {{wisdom: number, skillMultiplier: number}} `wisdom` is a ratio to add to the run's; `skillMultiplier`
 *   multiplies the award. No bonus when the build cannot be read.
 */
export function buildRoomExperience(playerDTO, gameData) {
    if (!playerDTO || !gameData) return NO_BONUS;
    const previous = getGameData();
    try {
        setGameData(gameData);
        const dto = structuredClone(playerDTO);
        // The labyrinth allows no food, drink or combat scroll, as the sim worker strips them
        dto.food = [];
        dto.drinks = [];
        dto.scrollBuffs = [];
        const player = Player.createFromDTO(dto);
        player.zoneBuffs = [];
        player.extraBuffs = buildPlayerExtraBuffs([], dto);
        player.generatePermanentBuffs();
        player.clearBuffs();

        const stats = player.combatDetails.combatStats;
        const wisdom = Number(stats.combatExperience) || 0;
        const skillMultiplier = combatExperienceShares(stats).reduce(
            (total, { bonusKey, rate }) => total + rate * (1 + (Number(stats[bonusKey]) || 0)),
            0
        );
        return { wisdom, skillMultiplier: skillMultiplier > 0 ? skillMultiplier : 1 };
    } catch (error) {
        console.error('[RoomExperience] Reading the build experience bonuses failed:', error);
        return NO_BONUS;
    } finally {
        setGameData(previous);
    }
}

/**
 * What a combat room's `level x 50` award is multiplied by.
 * @param {number} runBonus - The run's own wisdom: labyrinth upgrade, crates and community buff, as a ratio
 * @param {{wisdom: number, skillMultiplier: number}|null} [build] - From `buildRoomExperience`; none adds nothing
 * @returns {number} Multiplier, 1 when nothing applies
 */
export function roomXpMultiplier(runBonus, build) {
    const { wisdom, skillMultiplier } = build || NO_BONUS;
    return (1 + runBonus + wisdom) * skillMultiplier;
}
