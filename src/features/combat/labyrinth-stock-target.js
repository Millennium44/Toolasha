/**
 * Labyrinth stock target
 *
 * How many torches, shrouds, beacons and crates the player keeps stocked for the Labyrinth: a
 * per-run need, times a chosen number of runs, less what the inventory already holds. The
 * Consumables panel's Labyrinth block sizes its shortfall here (the entry screen's "Buy supplies"
 * button now just opens that panel on its Labyrinth tab).
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import { readScopedChecked } from '../../utils/character-key.js';
import { measuredRuns, observedUse } from './labyrinth-run-ledger-math.js';

export { BASE_CAPS, CAP_FIELD, labCapacity } from './labyrinth-supplies.js';
export const CRATE_SLOTS = ['teaCrateItemHrid', 'coffeeCrateItemHrid', 'foodCrateItemHrid'];

/** The Consumables panel's default run target (`consumablesLabRuns`, 'settings' store). */
export const DEFAULT_LAB_RUNS = 5;

/**
 * What one run consumes of a supply: the average of the last five measured runs, or the full
 * capacity under the 'capacity' basis, and until a run has said.
 * @param {string} kind - torch | shroud | beacon
 * @param {number} capacity - What a run can carry
 * @param {Array<Object>} ledgerRuns - Run-ledger records, newest first
 * @param {string} basis - 'measured' | 'capacity'
 * @returns {{perRun: number, observedRuns: number}}
 */
export function labPerRunNeed(kind, capacity, ledgerRuns, basis) {
    // The last five measured runs, not the last five records: an excluded record would otherwise
    // take a slot from a real run
    const ledger = measuredRuns(ledgerRuns).slice(0, 5);
    const used = basis === 'capacity' ? [] : observedUse(ledger, kind);
    const perRun = used.length ? Math.ceil(used.reduce((sum, n) => sum + n, 0) / used.length) : capacity;
    return { perRun, observedRuns: used.length };
}

/**
 * How many of an item to buy to cover `runs` runs.
 * @param {number} perRun - One run's need
 * @param {number} runs - The run target
 * @param {number} held - What the inventory holds
 * @returns {number} Never negative
 */
export function labShortfall(perRun, runs, held) {
    return Math.max(0, Math.ceil(perRun * runs) - held);
}

/**
 * The stored stock target, read from storage exactly as the Consumables panel loads it, so it is
 * the same with the panel closed, or never opened.
 * Rejects when storage cannot be read: `storage.get` and `readScoped` answer a failed read with their
 * default, which would size the list to five runs or an empty ledger without a word, so the checked
 * reads tell a failed read from a value that was never saved. A caller must not turn that into a list.
 * @returns {Promise<{runs: number, ledgerRuns: Array<Object>, basis: string}>}
 */
export async function readLabStockTarget() {
    const stored = await storage.tryGet('consumablesLabRuns', 'settings');
    if (!stored) throw new Error('Could not read the Consumables run target');
    const runs = (stored.found && Number(stored.value)) || DEFAULT_LAB_RUNS;
    const read = await readScopedChecked('labyrinthRunLedger', 'labyrinth');
    if (!read.ok) throw new Error('Could not read the labyrinth run ledger');
    const ledger = read.value;
    const basis = config.getSettingValue('consumables_labPerRunBasis', 'measured') || 'measured';
    return { runs, ledgerRuns: Array.isArray(ledger) ? ledger : [], basis };
}
