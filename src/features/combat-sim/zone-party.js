/**
 * How many players the game lets into a zone, from the zone's own `actionDetailMap[zone].maxPartySize`, and what a
 * loaded party becomes there. A zone without a positive whole number has no limit here: none is invented.
 */

/**
 * @param {Object|null} gameData - Anything carrying `actionDetailMap`
 * @param {string} zoneHrid
 * @returns {number|null} Null when unknown
 */
export function zoneMaxPlayers(gameData, zoneHrid) {
    const max = gameData?.actionDetailMap?.[zoneHrid]?.maxPartySize;
    return Number.isInteger(max) && max > 0 ? max : null;
}

/**
 * What to simulate of a loaded party in a zone. Nothing handed in is changed.
 *
 * In a solo zone a party becomes the one player named (the first when unnamed), without the level-gap penalty the
 * party gave them. Over a limit above 1 nobody is picked for the player: `over` says to refuse.
 *
 * @param {Array<Object>} playerDTOs
 * @param {Object|null} gameData
 * @param {string} zoneHrid
 * @param {string|null} [keepHrid] - The player kept in a solo zone
 * @returns {{playerDTOs: Array<Object>, max: number|null, soloed: boolean, over: boolean}}
 */
export function partyForZone(playerDTOs, gameData, zoneHrid, keepHrid = null) {
    const max = zoneMaxPlayers(gameData, zoneHrid);
    const count = playerDTOs?.length || 0;
    if (max === null || count <= max) return { playerDTOs, max, soloed: false, over: false };
    if (max > 1) return { playerDTOs, max, soloed: false, over: true };
    const kept = playerDTOs.find((dto) => dto?.hrid === keepHrid) || playerDTOs[0];
    return { playerDTOs: [{ ...kept, debuffOnLevelGap: 0 }], max, soloed: true, over: false };
}

/**
 * @param {Object|null} gameData
 * @param {string} zoneHrid
 * @returns {string} The zone's name, or its hrid
 */
export function zoneName(gameData, zoneHrid) {
    return gameData?.actionDetailMap?.[zoneHrid]?.name || zoneHrid;
}

/**
 * @param {string} name - Zone name
 * @returns {string}
 */
export function soloZoneNote(name) {
    return `${name} is a solo zone: simulated without your party.`;
}

/**
 * @param {string} name - Zone name
 * @param {number} max
 * @param {number} count - Players loaded
 * @returns {string}
 */
export function overZoneLimitText(name, max, count) {
    return `${name} takes at most ${max} players (you have ${count}). Remove players to continue.`;
}

/** Said once over a run of several zones where some ran one player */
export const SOLO_ZONES_NOTE = 'Solo zones were simulated without your party.';
