/**
 * Live clear chance for labyrinth combat rooms.
 *
 * The tile badge's number comes from simulating thousands of fights before you
 * walk in. This answers a different question — you are 40 seconds into *this*
 * fight, on this much health, against a monster on that much: do you clear?
 *
 * The method is deliberately crude. Two rates are measured from the fight in
 * progress — how fast the monster's health is falling, and how fast yours is —
 * and carried forward to three finish lines: the monster dies, you die, the 120s
 * timer expires. No abilities, no procs, no monster mechanics; healing counts
 * only as slower loss.
 *
 * Damage arrives in blows, so a rate read off ten seconds is a guess and one read
 * off a minute is a measurement. Each side's future loss is a spread around its
 * rate that narrows as the fight supplies evidence. Early on that still says very
 * little, so the clear chance simulated for the room beforehand is weighed in,
 * by how much of the fight is still to come.
 *
 * Scored on 31 recorded fights (12 won, 19 timed out) at 10, 20, 40, 60 and 90 s,
 * with that simulated chance in hand: Brier 0.010 against 0.063 for the rule this
 * replaced, which five times said under 5% of a fight that was won or over 95% of
 * one that was lost. Without it the recordings cannot tell the two rules apart
 * (0.064), and a monster barely scratched is left as a range. No recorded fight
 * ended in a death; that side was checked on simulated fights only.
 *
 * Pure module: no DOM, no sockets, no game data. Whatever ends up feeding it
 * (socket fields or scraped bars) is somebody else's problem.
 */

/** Labyrinth combat rooms end in a loss at 120 seconds */
export const FIGHT_TIMEOUT_SECONDS = 120;

/**
 * Below this much elapsed time the rates are too noisy to publish. One lucky
 * crit in the first three seconds implies a monster dying in twelve.
 */
export const MIN_ELAPSED_SECONDS = 6;

/** Watched this long, a rate can stand on its own; before it the reading is shown as a range */
const CONFIDENT_SECONDS = FIGHT_TIMEOUT_SECONDS / 4;

/** The size of a typical blow, as a share of the health it lands on: what makes a rate uncertain */
const MONSTER_BLOW = 0.08;
const PLAYER_BLOW = 0.1;

/** Neither the simulated chance nor the measured one is trusted past this, so the other can always overrule it */
const CHANCE_FLOOR = 0.02;

/** A chance beyond these is shown as "under" or "over", never as 0% or 100%, while the fight is running */
const SHOWN_FLOOR = 0.05;

/** A battle older than the room timer by more than this was timed by a wrong clock */
const CLOCK_SLACK_SECONDS = 5;

/**
 * Standard normal CDF, Abramowitz & Stegun 26.2.17. Accurate to ~7.5e-8, which
 * is far past what a rate measured off two health bars deserves.
 * @param {number} z - Standard score
 * @returns {number} P(Z <= z)
 */
export function normalCdf(z) {
    const sign = z < 0 ? -1 : 1;
    const x = Math.abs(z) / Math.SQRT2;
    const t = 1 / (1 + 0.3275911 * x);
    const y =
        1 -
        ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
            t *
            Math.exp(-x * x);
    return 0.5 * (1 + sign * y);
}

/**
 * Chance that at least `needed` health is lost over the next `ahead` seconds.
 *
 * Blows of size `blow` landing at the measured rate: the spread of what is still
 * to come covers both the luck of the blows ahead and how little of the rate has
 * been seen. A side not hit yet still gets one blow's worth of doubt.
 * @param {number} needed - Share of maximum health still to lose
 * @param {number} lost - Share lost over the window
 * @param {number} observed - Seconds in the window
 * @param {number} ahead - Seconds to come
 * @param {number} blow - Typical blow, as a share of maximum health
 * @returns {number} 0..1
 */
function chanceOfLosing(needed, lost, observed, ahead, blow) {
    if (ahead <= 0) return 0;
    const variance = ((lost * blow + blow * blow) / observed) * ahead * (1 + ahead / observed);
    return normalCdf(((lost / observed) * ahead - needed) / Math.sqrt(variance));
}

/**
 * Two chances averaged in log-odds.
 * @param {number} measured - From the fight so far
 * @param {number} prior - Simulated before it
 * @param {number} seen - Share of the fight seen, 0..1: the measured one's weight
 * @returns {number} 0..1
 */
function weighIn(measured, prior, seen) {
    const logit = (chance) => {
        const p = Math.min(1 - CHANCE_FLOOR, Math.max(CHANCE_FLOOR, chance));
        return Math.log(p / (1 - p));
    };
    return 1 / (1 + Math.exp(-(seen * logit(measured) + (1 - seen) * logit(prior))));
}

/**
 * When a labyrinth fight began, on this device's clock.
 *
 * A `new_battle` usually arrives as its fight starts, but not after a page reload (it
 * is sent again mid-fight, with its original `spawnTime`) nor out of a frozen tab (it is
 * handled late). Taking its arrival for the start handed such a fight a fresh 120 s.
 *
 * @param {Object} args
 * @param {number} args.arrivedAt - When the battle was received, ms
 * @param {string} [args.spawnTime] - The monster's, server clock
 * @param {string} [args.loginTime] - `init_character_data.currentTimestamp`, server clock. A battle older
 *   than the login was sent again right behind it, so the two stamps give its age on one clock
 * @param {number|null} [args.clockOffset] - Device clock minus server's, when it has been learned
 * @param {boolean} [args.underway] - The battle already shows blows or swings
 * @returns {number|null} Milliseconds, or null when the start cannot be known
 */
export function fightStartedAt({ arrivedAt, spawnTime, loginTime, clockOffset = null, underway = false }) {
    // An unset time is year 1, which parses to a negative number
    const spawn = Date.parse(spawnTime ?? '');
    const login = Date.parse(loginTime ?? '');
    let start = null;
    if (spawn > 0) {
        if (clockOffset !== null) start = spawn + clockOffset;
        else if (login > spawn) start = arrivedAt - (login - spawn);
    }
    if (start !== null && arrivedAt - start <= (FIGHT_TIMEOUT_SECONDS + CLOCK_SLACK_SECONDS) * 1000) {
        return Math.min(arrivedAt, start);
    }
    return underway ? null : arrivedAt;
}

/**
 * Estimate the chance of clearing the room from the state of the fight so far.
 *
 * Fractions are of maximum, so 1 is untouched and 0 is dead. They are all this
 * needs: absolute hitpoints would not change any of the arithmetic.
 *
 * Rates are measured over the window you have actually watched, not assumed to
 * run back to a full health bar. Watching a fight from its start is the normal
 * case but not a requirement — the first update can arrive with damage already
 * done, and an estimator that insisted on full health would simply never
 * appear. What being late can cost you is the clock: with the time already spent
 * unknown, pass `remainingSeconds: null`. Most lost rooms run out of time, so no
 * chance is quoted then — except a low one, when even the longest the room could
 * still run is not enough.
 *
 * @param {Object} state - Fight in progress
 * @param {number} state.monsterHpFraction - Monster health remaining now, 0..1
 * @param {number} state.playerHpFraction - Your health remaining now, 0..1
 * @param {number} [state.observedSeconds] - Length of the watched window;
 *   defaults to elapsedSeconds
 * @param {number} [state.elapsedSeconds] - Seconds since the fight started, for
 *   the common case where those are the same thing
 * @param {number} [state.monsterLostFraction] - Monster health lost over the
 *   window; defaults to everything below full
 * @param {number} [state.playerLostFraction] - Yours over the window
 * @param {number|null} [state.remainingSeconds] - Time left on the room timer;
 *   null when unknown, omitted to derive it from elapsedSeconds
 * @param {number|null} [state.prior] - Clear chance simulated for this room beforehand, 0..1
 * @param {number} [state.timeoutSeconds] - Room timer, for the rare non-120s case
 * @returns {Object|null} { clearChance, reason, killSeconds, deathSeconds,
 *   remainingSeconds, timerKnown, confident, settled } — null when the state is unusable;
 *   `settled` when the fight is already decided
 */
export function estimateLiveClearChance(state) {
    const monsterHp = Number(state?.monsterHpFraction);
    const playerHp = Number(state?.playerHpFraction);
    const timeout = Number(state?.timeoutSeconds) || FIGHT_TIMEOUT_SECONDS;
    const elapsed = Number(state?.elapsedSeconds);
    const observed = Number.isFinite(Number(state?.observedSeconds)) ? Number(state.observedSeconds) : elapsed;

    if (![monsterHp, playerHp, observed].every(Number.isFinite)) return null;
    if (monsterHp < 0 || monsterHp > 1 || playerHp < 0 || playerHp > 1 || observed < 0) return null;

    // Health lost over the window. Absent an explicit figure the fight was
    // watched from full, so everything missing was lost while watching.
    const monsterLost = Math.max(
        0,
        Number.isFinite(Number(state?.monsterLostFraction)) ? Number(state.monsterLostFraction) : 1 - monsterHp
    );
    const playerLost = Math.max(
        0,
        Number.isFinite(Number(state?.playerLostFraction)) ? Number(state.playerLostFraction) : 1 - playerHp
    );

    let remaining;
    if (state?.remainingSeconds === null) {
        remaining = null;
    } else if (Number.isFinite(Number(state?.remainingSeconds))) {
        remaining = Math.max(0, Number(state.remainingSeconds));
    } else {
        remaining = Number.isFinite(elapsed) ? Math.max(0, timeout - elapsed) : null;
    }

    // Settled fights need no estimate, and must not be run through the rate
    // math — a dead monster has an undefined time-to-die
    const settled = { remainingSeconds: remaining, timerKnown: remaining !== null, confident: true, settled: true };
    if (monsterHp <= 0) return { clearChance: 1, reason: 'monster is down', ...settled };
    if (playerHp <= 0) return { clearChance: 0, reason: 'you are down', ...settled };
    if (remaining !== null && remaining <= 0) return { clearChance: 0, reason: 'out of time', ...settled };

    if (observed < MIN_ELAPSED_SECONDS) {
        return {
            clearChance: null,
            reason: 'too early to tell',
            remainingSeconds: remaining,
            timerKnown: remaining !== null,
            confident: false,
        };
    }

    // Time each side has left at the rate measured over the window
    const killSeconds = monsterLost > 0 ? (monsterHp * observed) / monsterLost : Infinity;
    const deathSeconds = playerLost > 0 ? (playerHp * observed) / playerLost : Infinity;

    // With the clock unknown this is the longest the room can still run
    const ahead = remaining ?? Math.max(0, timeout - observed);
    const kills = chanceOfLosing(monsterHp, monsterLost, observed, ahead, MONSTER_BLOW);
    // You have to last until the kill, or to the end of the timer if that comes first
    const dies = chanceOfLosing(playerHp, playerLost, observed, Math.min(ahead, killSeconds), PLAYER_BLOW);
    let clearChance = kills * (1 - dies);

    const prior = state?.prior;
    const weighed = remaining !== null && Number.isFinite(prior);
    if (weighed) {
        clearChance = weighIn(clearChance, prior, Math.min(1, Math.max(observed / timeout, monsterLost, playerLost)));
    }

    let reason = dies > 1 - kills ? 'racing the monster' : 'racing the clock';
    if (killSeconds === Infinity) reason = 'not damaging it';
    // Less than one ordinary blow landed is no rate at all: a fight has been won after 40 s of that
    const measured = observed >= CONFIDENT_SECONDS && monsterLost >= MONSTER_BLOW;
    if (remaining === null && !(measured && clearChance < SHOWN_FLOOR)) {
        clearChance = null;
        reason = 'joined in progress, room timer unknown';
    }

    return {
        clearChance,
        reason,
        killSeconds,
        deathSeconds,
        remainingSeconds: remaining,
        timerKnown: remaining !== null,
        confident: weighed || measured,
    };
}

/** Display granularity. Anything finer is jitter dressed up as precision. */
const DISPLAY_STEP_PCT = 5;

/**
 * The one-line form for the action bar.
 *
 * Quoted in steps of five. Rates measured off two health bars do not support a
 * figure to the percentage point, and a readout wobbling between 71 and 73 as
 * blows land reads as noise however accurate its average is. A fight still
 * running is never called: past either end it reads "under 5%" or "over 95%",
 * and 0% and 100% are kept for one that is over.
 *
 * @param {Object|null} estimate - Result of estimateLiveClearChance
 * @returns {string} Empty when there is nothing worth saying yet
 */
export function formatLiveClearChance(estimate) {
    if (!estimate) return '';
    if (estimate.clearChance === null) return '';
    const chance = estimate.clearChance;
    let shown = `~${Math.round((chance * 100) / DISPLAY_STEP_PCT) * DISPLAY_STEP_PCT}%`;
    if (!estimate.settled && chance < SHOWN_FLOOR) shown = `<${SHOWN_FLOOR * 100}%`;
    else if (!estimate.settled && chance > 1 - SHOWN_FLOOR) shown = `>${100 - SHOWN_FLOOR * 100}%`;
    // A number the fight has not yet earned is marked, not hidden: watching it
    // firm up is itself informative
    return estimate.confident ? `Clear ${shown}` : `Clear ${shown}?`;
}
