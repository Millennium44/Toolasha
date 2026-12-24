import { isTestServer } from '../../../utils/server-gate.js';
import { getGameData } from './game-data.js';

/**
 * Whether the 2026-12-04 combat patch ("Dragon Planet") applies to this run:
 * tier scaling of stamina and experience, and the monsters' first ability use.
 * The 2026-12-06 minor test patch rides on the same flag (new experience
 * multipliers, Fortify on every enemy attack, three stacks). Both servers run
 * them; the old rules remain for a payload built from data without the patch.
 *
 * The engine runs in a worker, so the main thread reads the answer off the game
 * data and ships it in the game-data payload
 * (`dragonPlanetRules`, see `buildGameDataPayload`). A payload without the key —
 * only a test or a script builds one — falls back to asking the host.
 * Read at the point of use, never cached, so a test can drive both rules.
 *
 * @returns {boolean} True for the new rules, false for the old
 */
export function dragonPlanetRules() {
    const flag = getGameData()?.dragonPlanetRules;
    return typeof flag === 'boolean' ? flag : isTestServer();
}
