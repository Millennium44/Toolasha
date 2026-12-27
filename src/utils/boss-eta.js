/**
 * Boss battle ETA
 *
 * A combat zone with a boss cycles bosses on a fixed cadence: every Nth
 * battle is the boss (`battlesPerBoss`, read from the zone's
 * `combatZoneInfo.fightInfo` — see `combat-sim/engine/zone.js`, whose
 * `getRandomEncounter()` resets its kill counter to 1 and spawns the boss the
 * moment that counter hits `battlesPerBoss`). Battle numbers are a running
 * total, not a per-cycle count, so battle #323 at `battlesPerBoss` 10 is not
 * "3 into this cycle" by itself — it needs the same arithmetic every reader of
 * this module gets for free: the next boss is the next multiple of 10 at or
 * above 323, which is 330.
 *
 * ## Whose question this answers
 *
 * "When am I free to start another action" — which is when the boss *dies*,
 * not when it starts fighting. So the estimate spans the unfinished remainder
 * of the current battle plus every battle up to and including the boss fight
 * itself. The current battle counts as an average one of its own kind less the
 * time it has already run, and as nothing once it has outrun that. At the
 * "boss now" edge (the running battle already IS the boss) an outrun average
 * says nothing about when the boss dies, so the chip drops the time.
 *
 * ## Two averages
 *
 * A boss wave carries 1.5 to 2.25 times the health of an average normal wave,
 * so boss fights are timed apart from the rest. Until one has been timed the
 * boss is counted as a normal battle and the figure is marked with a "+".
 */

import { approxEta } from './progress-eta.js';

/** Keep the last this-many inter-battle gaps for the rolling average */
export const DEFAULT_MAX_SAMPLES = 15;

/**
 * Above this a gap is not a slow battle, it is a disconnect or an AFK — the
 * player left the loop entirely and came back. Ordinary battles across every
 * zone run in seconds; two minutes gives a labyrinth-tier fight or a laggy
 * client generous room without also swallowing a real outage.
 */
export const DEFAULT_MAX_GAP_MS = 2 * 60 * 1000;

/** The same cutoff for a boss fight, which can honestly run past two minutes */
export const DEFAULT_MAX_BOSS_GAP_MS = 10 * 60 * 1000;

/**
 * Where the current battle sits in the boss cycle.
 *
 * @param {number} battleNumber - The running battle number (`battleId` off `new_battle`)
 * @param {number} battlesPerBoss - N, the zone's boss cadence
 * @returns {{battlesRemaining: number, bossBattleNumber: number, isBossNow: boolean}|null}
 *   `battlesRemaining` counts full battles strictly after the current one, up
 *   to and including the boss — 0 when the current battle already is the
 *   boss. Null when either input is not a usable positive number.
 */
export function battlesToBoss(battleNumber, battlesPerBoss) {
    const n = Number(battlesPerBoss);
    const b = Number(battleNumber);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (!Number.isFinite(b) || b <= 0) return null;

    const remainder = b % n;
    const isBossNow = remainder === 0;
    const battlesRemaining = isBossNow ? 0 : n - remainder;

    return { battlesRemaining, bossBattleNumber: b + battlesRemaining, isBossNow };
}

/**
 * Where the current wave sits in a dungeon, whose boss is simply the final
 * wave. Unlike a boss-cycle zone there is no `battlesPerBoss` cadence — the
 * dungeon runs a fixed `maxWaves` and the last one is the boss — so this reads
 * the wave number straight off `new_battle` (`data.wave`) instead.
 *
 * Returns the same shape as {@link battlesToBoss} so the same
 * `formatBossEta` / `bossEtaMs` / `bossEtaTooltip` render it, with the wave
 * gap standing in for the battle gap (a dungeon fires one `new_battle` per
 * wave, so the rolling average is already per-wave).
 *
 * @param {number} currentWave - The wave now being fought (`data.wave`, 1-based)
 * @param {number} maxWaves - Total waves in the dungeon (`dungeonInfo.maxWaves`)
 * @returns {{battlesRemaining: number, bossBattleNumber: number, isBossNow: boolean}|null}
 *   `battlesRemaining` is the waves strictly after the current one up to and
 *   including the final boss wave — 0 when already on the last wave. Null when
 *   either input is not a usable positive number.
 */
export function wavesToDungeonBoss(currentWave, maxWaves) {
    const w = Number(currentWave);
    const m = Number(maxWaves);
    if (!Number.isFinite(m) || m <= 0) return null;
    if (!Number.isFinite(w) || w <= 0) return null;

    const clampedWave = Math.min(w, m);
    const battlesRemaining = m - clampedWave;

    return { battlesRemaining, bossBattleNumber: m, isBossNow: battlesRemaining === 0 };
}

/**
 * Add one inter-battle gap to a rolling sample window, dropping implausible
 * outliers rather than letting one disconnect wreck the average.
 *
 * @param {Array<number>} samples - Existing gaps, oldest first
 * @param {number} gapMs - The new gap
 * @param {Object} [options]
 * @param {number} [options.maxSamples] - Window size
 * @param {number} [options.maxGapMs] - Gaps above this are dropped, not averaged
 * @returns {Array<number>} A new array — the input is never mutated
 */
export function addBattleGap(samples, gapMs, { maxSamples = DEFAULT_MAX_SAMPLES, maxGapMs = DEFAULT_MAX_GAP_MS } = {}) {
    const existing = Array.isArray(samples) ? samples : [];
    if (!Number.isFinite(gapMs) || gapMs <= 0 || gapMs > maxGapMs) return existing;

    const next = [...existing, gapMs];
    return next.length > maxSamples ? next.slice(next.length - maxSamples) : next;
}

/**
 * The rolling average battle duration.
 *
 * @param {Array<number>} samples - From `addBattleGap`
 * @returns {number|null} Milliseconds, or null with no samples yet
 */
export function averageBattleMs(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return null;
    return samples.reduce((sum, value) => sum + value, 0) / samples.length;
}

/**
 * Milliseconds until the boss battle is defeated — not merely reached.
 *
 * @param {number} battlesRemaining - From `battlesToBoss`
 * @param {number|null} avgBattleMs - Rolling average of the normal battles, or null
 * @param {number|null} [avgBossMs] - Rolling average of the boss battles, or null
 *   before one has been timed (the normal average stands in)
 * @param {number} [elapsedMs] - How long the current battle has run
 * @returns {number|null} Null without the averages the count needs, 0 for a boss fight past its average
 */
export function bossEtaMs(battlesRemaining, avgBattleMs, avgBossMs = null, elapsedMs = 0) {
    if (!Number.isFinite(battlesRemaining) || battlesRemaining < 0) return null;
    const boss = Number.isFinite(avgBossMs) && avgBossMs > 0 ? avgBossMs : avgBattleMs;
    if (!Number.isFinite(boss) || boss <= 0) return null;
    const fought = Math.max(0, Number(elapsedMs) || 0);
    if (battlesRemaining === 0) return Math.max(0, boss - fought);
    if (!Number.isFinite(avgBattleMs) || avgBattleMs <= 0) return null;
    // What is left of the current battle, the normal battles between it and the boss, then the boss fight.
    return Math.max(0, avgBattleMs - fought) + (battlesRemaining - 1) * avgBattleMs + boss;
}

/**
 * The header chip text.
 *
 * @param {{battlesRemaining: number, isBossNow: boolean}|null} info - From `battlesToBoss`
 * @param {number|null} avgBattleMs - Rolling average battle duration, or null
 *   before enough samples exist — the count alone is shown until then
 * @param {number|null} [avgBossMs] - Rolling average boss fight, or null before one is timed
 * @param {number} [elapsedMs] - How long the current battle has run
 * @returns {string} Empty when `info` is null
 */
export function formatBossEta(info, avgBattleMs, avgBossMs = null, elapsedMs = 0) {
    if (!info) return '';
    const { battlesRemaining, isBossNow } = info;
    const countText = isBossNow ? 'boss now' : `${battlesRemaining} to boss`;

    const eta = bossEtaMs(battlesRemaining, avgBattleMs, avgBossMs, elapsedMs);
    if (!eta) return countText;

    const left = approxEta(eta);
    // "+" while no boss fight is timed; a time in words takes none, and the tooltip says the same
    const untimed = (Number.isFinite(avgBossMs) && avgBossMs > 0) || !left.startsWith('~') ? '' : '+';
    return `${countText} · ${left}${untimed} left`;
}

/**
 * A tooltip spelling out the arithmetic behind `formatBossEta`.
 *
 * @param {{battlesRemaining: number, bossBattleNumber: number, isBossNow: boolean}|null} info
 * @param {number|null} avgBattleMs
 * @param {string} [noun='battle'] - What one unit is called — 'battle' for a
 *   boss-cycle zone, 'wave' for a dungeon — so the tooltip reads naturally
 *   for both.
 * @param {number|null} [avgBossMs]
 * @returns {string} Empty when `info` is null
 */
export function bossEtaTooltip(info, avgBattleMs, noun = 'battle', avgBossMs = null) {
    if (!info) return '';
    const { battlesRemaining, bossBattleNumber, isBossNow } = info;
    const plural = (count) => `${count} ${noun}${count === 1 ? '' : 's'}`;

    const lines = [
        isBossNow
            ? `This ${noun} is the boss (${noun} #${bossBattleNumber}).`
            : `Boss is ${noun} #${bossBattleNumber} (${battlesRemaining} more ${noun}${
                  battlesRemaining === 1 ? '' : 's'
              } first).`,
    ];

    const bossTimed = Number.isFinite(avgBossMs) && avgBossMs > 0;
    if (bossEtaMs(battlesRemaining, avgBattleMs, avgBossMs) === null) {
        lines.push(`Not enough ${noun}s tracked yet for a time estimate.`);
    } else if (bossTimed) {
        const normal = isBossNow
            ? ''
            : `${approxEta(avgBattleMs)}/${noun} average × ${plural(battlesRemaining)} (including the current one) + `;
        lines.push(
            `${normal}${approxEta(avgBossMs)} boss fight average, less the time this ${noun} has run ≈ ` +
                'time until the boss is defeated.'
        );
    } else {
        lines.push(
            `${approxEta(avgBattleMs)}/${noun} average × ${plural(battlesRemaining + 1)} (including the current one), ` +
                `less the time this ${noun} has run. ` +
                'No boss fight timed yet, so it is counted as a normal one and the real time is likely longer.'
        );
    }

    return lines.join(' ');
}
