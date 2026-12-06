import { isTestServer } from '../../../utils/server-gate.js';
import { getGameData } from './game-data.js';

/**
 * Whether the 2026-12-04 combat patch ("Dragon Planet") applies to this run:
 * tier scaling of stamina and experience, and the monsters' first ability use.
 * The 2026-12-06 minor test patch rides on the same flag (new experience
 * multipliers, Fortify on every enemy attack, three stacks): both are test
 * server only and will reach live together.
 *
 * The engine runs in a worker, where the page host is not visible, so the main
 * thread decides and ships the answer in the game-data payload
 * (`dragonPlanetRules`, see `buildGameDataPayload`). A payload without the key —
 * a run built on the main thread, or a test — falls back to asking the host.
 * Read at the point of use, never cached, so a test can drive both rules.
 *
 * @returns {boolean} True for the new rules (test server), false for the old
 */
export function dragonPlanetRules() {
    const flag = getGameData()?.dragonPlanetRules;
    return typeof flag === 'boolean' ? flag : isTestServer();
}
