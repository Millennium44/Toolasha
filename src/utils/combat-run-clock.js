/**
 * How long a live combat run has lasted, for the per-hour and per-day figures.
 *
 * The run's clock starts at the server's `combatStartTime`. While the character is
 * fighting it runs to "now". Once the running action is no longer combat (the player
 * stopped, or is crafting something) nothing is earned any more, so a clock that keeps
 * running makes every rate fall for as long as the tab stays open. The clock is cut at
 * the last battle message instead; a new fight carries a new start time and so a new run.
 *
 * Where the action list has not loaded the clock cannot tell, and runs to "now" as it
 * always did.
 */
import dataManager from '../core/data-manager.js';
import { runningCombatAction } from './combat-actions.js';
import { localTimeOf } from '../core/server-clock.js';

/**
 * Seconds the live run has been going.
 *
 * @param {{combatStartTime?: string|number, timestamp?: number, durationSeconds?: number}|null} data - Live snapshot
 * @param {number} [now] - Timestamp (ms), for tests
 * @returns {number} Seconds, or the snapshot's own duration (0 when unknown)
 */
export function liveRunSeconds(data, now = Date.now()) {
    const fallback = data?.durationSeconds || 0;
    if (!data?.combatStartTime) return fallback;
    // The start is the server's stamp; `now` and `data.timestamp` are this device's
    const startMs = localTimeOf(new Date(data.combatStartTime).getTime());
    if (!Number.isFinite(startMs)) return fallback;

    let endMs = now;
    let actions = null;
    try {
        actions = dataManager.getCurrentActions?.();
    } catch {
        actions = null;
    }
    // Loaded, and nothing in combat is running: the run ended with its last battle message
    if (Array.isArray(actions) && !runningCombatAction(actions) && Number.isFinite(data.timestamp)) {
        endMs = Math.min(now, data.timestamp);
    }

    const elapsed = (endMs - startMs) / 1000;
    return elapsed > 0 ? elapsed : fallback;
}
